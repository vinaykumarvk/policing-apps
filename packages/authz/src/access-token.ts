// Platform access token (ADR-006 Phase 1, D-P1-1 / D-P1-2; docs/spec/adr006-p1/decisions.md).
//
// platform-api mints one EdDSA (Ed25519) JWS per audience: header {alg:'EdDSA', kid, typ:'at+jwt'}, claims pinned by
// schemas/platform-access-token.v1.json. Every domain verifies it against the platform JWKS (createJwksResolver).
//
// verifyAccessToken never throws: it resolves {ok:true, claims} or {ok:false, code} with
//   TOKEN_TYPE     - a correctly signed platform token whose typ is not at+jwt (launch+jwt, dlg+jwt, JWT, ...)
//   TOKEN_AUDIENCE - aud is not exactly the verifier's audience (another service, or an array of audiences)
//   TOKEN_EXPIRED  - exp passed beyond the 30 s tolerance, or iat older than the 300 s max age (+ tolerance)
//   TOKEN_INVALID  - everything else (not a JWS, alg other than EdDSA, unknown kid, bad signature, wrong iss,
//                    claims outside the schema, JWKS unobtainable)
// Order: header shape -> signature (EdDSA only, key from the JWKS by kid) -> typ -> iss -> aud -> time -> schema.
// The signature is checked before typ/aud/time, so an unsigned or forged token can only ever earn TOKEN_INVALID.
//
// Errors and results never carry token or key material.
import { randomUUID } from "node:crypto";
import { CompactSign, compactVerify, decodeProtectedHeader } from "jose";
import type { JwksResolver, PlatformSigningKey, PostingClaim } from "./delegation";
import { PLATFORM_TOKEN_ISSUER } from "./delegation";
import accessTokenSchemaJson from "./schemas/platform-access-token.v1.json";

export const ACCESS_TOKEN_TYP = "at+jwt";
export const ACCESS_TOKEN_TTL_SECONDS = 300;
export const ACCESS_TOKEN_MAX_AGE_SECONDS = 300;
export const ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS = 30;
/**
 * Service ids (services.json): the six domain audiences of D-P1-1, plus entity-registry and read-models (ADR-006 D-P5-1;
 * read-models is the audience of apps/read-side-api, which also hosts search), and raise112 (RAISE-112 P02).
 */
export const ACCESS_TOKEN_AUDIENCES = [
  "dopams",
  "forensic",
  "social-media",
  "kavach",
  "iqw",
  "knowledge",
  "entity-registry",
  "read-models",
  "raise112",
] as const;
export type AccessTokenAudience = (typeof ACCESS_TOKEN_AUDIENCES)[number];
export const ACCESS_TOKEN_COOKIE_PREFIX = "pp_at_";
/** Upper bound on the compact serialisation accepted by the verifier (a real token is well under 2 KiB). */
export const ACCESS_TOKEN_MAX_LENGTH = 8192;

/** D-P1-2: the access token cookie for an audience, hyphen kept (pp_at_social-media). */
export function accessTokenCookieName(aud: string): string {
  return `${ACCESS_TOKEN_COOKIE_PREFIX}${aud}`;
}

export function isAccessTokenAudience(value: unknown): value is AccessTokenAudience {
  return typeof value === "string" && (ACCESS_TOKEN_AUDIENCES as readonly string[]).includes(value);
}

export interface AccessTokenScope {
  tenant: string;
  nodes: string[];
}

/** Payload of an at+jwt (schemas/platform-access-token.v1.json). */
export interface AccessTokenClaims {
  iss: typeof PLATFORM_TOKEN_ISSUER;
  aud: AccessTokenAudience;
  sub: string;
  preferred_username: string;
  roles: string[];
  scope: AccessTokenScope;
  postings: PostingClaim[];
  sid: string;
  auth_time: number;
  stepup_at?: number;
  iat: number;
  exp: number;
  jti: string;
}

/** What the issuer supplies; iss, iat, exp and jti are set by mintAccessToken. */
export type AccessTokenInput = Omit<AccessTokenClaims, "iss" | "iat" | "exp" | "jti">;

export type AccessTokenErrorCode = "TOKEN_INVALID" | "TOKEN_EXPIRED" | "TOKEN_AUDIENCE" | "TOKEN_TYPE";

export type AccessTokenVerifyResult =
  | { ok: true; claims: AccessTokenClaims }
  | { ok: false; code: AccessTokenErrorCode };

/** mintAccessToken refuses claims outside the schema (an issuer bug, never user input). Carries paths only, no values. */
export class AccessTokenClaimsError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`access token claims invalid: ${problems.join("; ")}`);
    this.name = "AccessTokenClaimsError";
    this.problems = problems;
  }
}

// ---------------------------------------------------------------- schema validation
//
// The claims are validated against platform-access-token.v1.json itself, by a small interpreter of the JSON Schema
// keywords that file uses. Any keyword it does not implement makes module load fail (fail closed: a schema edit can
// never silently weaken validation). __tests__/access-token.test.ts cross-checks it against Ajv 2020-12 (strict).
type SchemaNode = Record<string, unknown>;

const ANNOTATION_KEYWORDS = new Set(["$schema", "$id", "$comment", "title", "description"]);
const SUPPORTED_KEYWORDS = new Set([
  "type", "const", "enum", "properties", "required", "additionalProperties", "items", "minItems", "maxItems",
  "uniqueItems", "minLength", "maxLength", "minimum", "maximum", "pattern", "format", "anyOf",
]);
const UUID_RE = /^(?:urn:uuid:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function assertSupportedSchema(node: unknown, at: string): void {
  if (!node || typeof node !== "object" || Array.isArray(node)) throw new Error(`access-token schema: ${at} is not a schema object`);
  for (const [k, v] of Object.entries(node as SchemaNode)) {
    if (ANNOTATION_KEYWORDS.has(k)) continue;
    if (!SUPPORTED_KEYWORDS.has(k)) throw new Error(`access-token schema: unsupported keyword ${k} at ${at}`);
    if (k === "format" && v !== "uuid") throw new Error(`access-token schema: unsupported format ${String(v)} at ${at}`);
    if (k === "additionalProperties" && v !== false) throw new Error(`access-token schema: additionalProperties must be false at ${at}`);
    if (k === "properties") for (const [p, s] of Object.entries(v as SchemaNode)) assertSupportedSchema(s, `${at}/properties/${p}`);
    if (k === "items") assertSupportedSchema(v, `${at}/items`);
    if (k === "anyOf") (v as unknown[]).forEach((s, i) => assertSupportedSchema(s, `${at}/anyOf/${i}`));
  }
}

function typeMatches(type: unknown, value: unknown): boolean {
  switch (type) {
    case "object": return !!value && typeof value === "object" && !Array.isArray(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    default: return false;
  }
}

function codePoints(s: string): number {
  let n = 0;
  for (const _ of s) n += 1;
  return n;
}

function validateNode(schema: SchemaNode, value: unknown, at: string, problems: string[]): void {
  if ("type" in schema && !typeMatches(schema.type, value)) {
    problems.push(`${at || "/"} must be ${String(schema.type)}`);
    return;
  }
  if ("const" in schema && value !== schema.const) problems.push(`${at} must equal the pinned constant`);
  if ("enum" in schema && !(schema.enum as unknown[]).includes(value)) problems.push(`${at} is not an allowed value`);
  if ("anyOf" in schema) {
    const ok = (schema.anyOf as SchemaNode[]).some((s) => {
      const sub: string[] = [];
      validateNode(s, value, at, sub);
      return sub.length === 0;
    });
    if (!ok) problems.push(`${at} matches no allowed shape`);
  }
  if (typeof value === "string") {
    const len = codePoints(value);
    if (typeof schema.minLength === "number" && len < schema.minLength) problems.push(`${at} is too short`);
    if (typeof schema.maxLength === "number" && len > schema.maxLength) problems.push(`${at} is too long`);
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) problems.push(`${at} has the wrong format`);
    if (schema.format === "uuid" && !UUID_RE.test(value)) problems.push(`${at} must be a uuid`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) problems.push(`${at} is below the minimum`);
    if (typeof schema.maximum === "number" && value > schema.maximum) problems.push(`${at} is above the maximum`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) problems.push(`${at} has too few items`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) problems.push(`${at} has too many items`);
    if (schema.uniqueItems === true && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) {
      problems.push(`${at} has duplicate items`);
    }
    if (schema.items) value.forEach((v, i) => validateNode(schema.items as SchemaNode, v, `${at}/${i}`, problems));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, SchemaNode>;
    for (const r of (schema.required ?? []) as string[]) {
      if (!Object.prototype.hasOwnProperty.call(obj, r)) problems.push(`${at}/${r} is required`);
    }
    for (const [k, v] of Object.entries(obj)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) validateNode(props[k], v, `${at}/${k}`, problems);
      else if (schema.additionalProperties === false) problems.push(`${at}/${k} is not an allowed claim`);
    }
  }
}

/** The v1 claims schema (JSON Schema 2020-12). */
export const ACCESS_TOKEN_CLAIMS_SCHEMA: Readonly<SchemaNode> = accessTokenSchemaJson as unknown as SchemaNode;
assertSupportedSchema(ACCESS_TOKEN_CLAIMS_SCHEMA, "#");

/** Validates a claims object against platform-access-token.v1.json; returns problem paths (empty = valid). */
export function validateAccessTokenClaims(claims: unknown): string[] {
  const problems: string[] = [];
  validateNode(ACCESS_TOKEN_CLAIMS_SCHEMA as SchemaNode, claims, "", problems);
  return problems;
}

// ---------------------------------------------------------------- mint (platform-api only)

/**
 * Mints an at+jwt for one audience: iss platform-api, iat = now, exp = iat + 300, jti = random uuid. The full payload
 * is validated against the v1 schema before signing; invalid claims throw AccessTokenClaimsError.
 */
export async function mintAccessToken(
  signingKey: PlatformSigningKey,
  claims: AccessTokenInput,
  now: Date,
): Promise<{ token: string; jti: string; iat: number; exp: number }> {
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + ACCESS_TOKEN_TTL_SECONDS;
  const jti = randomUUID();
  const problems: string[] = [];
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw new AccessTokenClaimsError(["/ must be object"]);
  // Deep copy (no aliasing of caller arrays); unknown members are carried through so the closed schema refuses them.
  const input = JSON.parse(JSON.stringify(claims)) as Record<string, unknown>;
  for (const reserved of ["iss", "iat", "exp", "jti"]) {
    if (reserved in input) problems.push(`/${reserved} is set by mintAccessToken`);
  }
  const payload = { iss: PLATFORM_TOKEN_ISSUER, ...input, iat, exp, jti } as unknown as AccessTokenClaims;
  problems.push(...validateAccessTokenClaims(payload));
  if (typeof payload.auth_time === "number" && payload.auth_time > iat) problems.push("/auth_time is in the future");
  if (typeof payload.stepup_at === "number" && payload.stepup_at > iat) problems.push("/stepup_at is in the future");
  if (problems.length > 0) throw new AccessTokenClaimsError(problems);
  const token = await new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
    .setProtectedHeader({ alg: "EdDSA", kid: signingKey.kid, typ: ACCESS_TOKEN_TYP })
    .sign(signingKey.key);
  return { token, jti, iat, exp };
}

// ---------------------------------------------------------------- verify (every domain)

const COMPACT_JWS_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** Header members that point at a key other than the JWKS; never honoured, so refused outright. */
const FOREIGN_KEY_HEADERS = ["jwk", "jku", "x5u", "x5c", "x5t", "x5t#S256"];

const fail = (code: AccessTokenErrorCode): AccessTokenVerifyResult => ({ ok: false, code });

/**
 * Verifies an at+jwt for `audience` against the platform JWKS. Never throws; see the module comment for the codes.
 * Time checks use `now` (default: the current time) with the 30 s tolerance: exp + 30 <= now -> TOKEN_EXPIRED,
 * now - iat > 300 + 30 -> TOKEN_EXPIRED, iat / auth_time / stepup_at more than 30 s in the future -> TOKEN_INVALID.
 */
export async function verifyAccessToken(
  token: unknown,
  opts: { audience: string; jwks: JwksResolver | null | undefined; now?: Date },
): Promise<AccessTokenVerifyResult> {
  try {
    return await verifyUnsafe(token, opts);
  } catch {
    return fail("TOKEN_INVALID");
  }
}

async function verifyUnsafe(
  token: unknown,
  opts: { audience: string; jwks: JwksResolver | null | undefined; now?: Date },
): Promise<AccessTokenVerifyResult> {
  if (!opts || !isAccessTokenAudience(opts.audience) || typeof opts.jwks !== "function") return fail("TOKEN_INVALID");
  if (typeof token !== "string" || token.length === 0 || token.length > ACCESS_TOKEN_MAX_LENGTH) return fail("TOKEN_INVALID");
  if (!COMPACT_JWS_RE.test(token)) return fail("TOKEN_INVALID");

  // 1. Header shape before any key lookup: EdDSA only, kid present, no embedded or remote key references.
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    return fail("TOKEN_INVALID");
  }
  if (header.alg !== "EdDSA" || typeof header.kid !== "string" || header.kid.length === 0) return fail("TOKEN_INVALID");
  if (FOREIGN_KEY_HEADERS.some((h) => h in header)) return fail("TOKEN_INVALID");

  // 2. Signature, pinned to EdDSA, key chosen from the JWKS by kid (unknown kid / wrong key / JWKS failure -> invalid).
  let payloadBytes: Uint8Array;
  try {
    const verified = await compactVerify(token, opts.jwks, { algorithms: ["EdDSA"] });
    payloadBytes = verified.payload;
  } catch {
    return fail("TOKEN_INVALID");
  }

  // 3. Token type: launch+jwt, dlg+jwt and plain JWTs are never access tokens.
  if (header.typ !== ACCESS_TOKEN_TYP) return fail("TOKEN_TYPE");

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes));
  } catch {
    return fail("TOKEN_INVALID");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return fail("TOKEN_INVALID");
  const p = payload as Record<string, unknown>;

  // 4. Issuer, then audience (exactly one, equal to ours).
  if (p.iss !== PLATFORM_TOKEN_ISSUER) return fail("TOKEN_INVALID");
  if (Array.isArray(p.aud)) return fail("TOKEN_AUDIENCE");
  if (typeof p.aud !== "string") return fail("TOKEN_INVALID");
  if (p.aud !== opts.audience) return fail("TOKEN_AUDIENCE");

  // 5. Time.
  const nowDate = opts.now instanceof Date && Number.isFinite(opts.now.getTime()) ? opts.now : new Date();
  const now = Math.floor(nowDate.getTime() / 1000);
  const tol = ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS;
  if (!Number.isInteger(p.exp) || !Number.isInteger(p.iat)) return fail("TOKEN_INVALID");
  const exp = p.exp as number;
  const iat = p.iat as number;
  if (exp + tol <= now) return fail("TOKEN_EXPIRED");
  if (now - iat > ACCESS_TOKEN_MAX_AGE_SECONDS + tol) return fail("TOKEN_EXPIRED");
  if (iat > now + tol) return fail("TOKEN_INVALID");
  if (exp <= iat || exp - iat > ACCESS_TOKEN_TTL_SECONDS) return fail("TOKEN_INVALID");
  if (typeof p.auth_time === "number" && p.auth_time > now + tol) return fail("TOKEN_INVALID");
  if (typeof p.stepup_at === "number" && p.stepup_at > now + tol) return fail("TOKEN_INVALID");

  // 6. Claims shape (closed v1 schema).
  if (validateAccessTokenClaims(p).length > 0) return fail("TOKEN_INVALID");
  return { ok: true, claims: p as unknown as AccessTokenClaims };
}
