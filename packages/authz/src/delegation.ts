// SU-DELEGATION-TOKEN — EdDSA (Ed25519) platform tokens (LLD FR-015 WP-1 §2.1, D-2, D-3; FR-008 §6.2; FR-012).
//
// Asymmetric only: platform-api holds the private key (PLATFORM_TOKEN_SIGNING_KEY) and signs launch and delegation
// tokens; every other service verifies against the public JWKS (PLATFORM_TOKEN_PUBLIC_KEYS or PLATFORM_TOKEN_JWKS_URL).
// The protected header is checked (alg === 'EdDSA', kid present) BEFORE any signature verification, and jwtVerify is
// pinned to algorithms ['EdDSA'] — HS256, alg=none, missing/unknown kid and keys outside the JWKS are all rejected.
// No dual mode: there is no HMAC fallback anywhere in this module.
//
// Errors never carry token or key material (ConfigError names the variable only; PlatformTokenError carries a code).
import { randomUUID } from "node:crypto";
import {
  SignJWT,
  createLocalJWKSet,
  createRemoteJWKSet,
  decodeProtectedHeader,
  errors as joseErrors,
  importJWK,
  jwtVerify,
  type JWK,
  type JWTPayload,
} from "jose";
import { NODE_PATH_RE } from "./scope";

export const PLATFORM_TOKEN_ISSUER = "platform-api";
export const LAUNCH_TOKEN_TTL_SECONDS = 60;
export const LAUNCH_CLOCK_TOLERANCE_SECONDS = 5;
export const DELEGATION_TOKEN_TTL_SECONDS = 900;
export const DELEGATION_CLOCK_TOLERANCE_SECONDS = 30;
export const DELEGATION_MAX_TOKEN_AGE_SECONDS = 900;
export const DEFAULT_JWKS_CACHE_SECONDS = 300;
/** Explicit token types (security review L-7): a launch token is never accepted as a delegation token or vice versa. */
export const LAUNCH_TOKEN_TYP = "launch+jwt";
export const DELEGATION_TOKEN_TYP = "dlg+jwt";
/**
 * Maximum token age from iat (security review L-6). jose adds the clock tolerance, so the effective limits are
 * 60 + 5 = 65 s (launch) and 900 + 30 = 930 s (delegation).
 */
export const LAUNCH_MAX_TOKEN_AGE_SECONDS = LAUNCH_TOKEN_TTL_SECONDS;
const MAX_SCOPE_ENTRIES = 64;

export type Audience = "dopams" | "forensic" | "social-media" | "kavach";

export interface PostingClaim {
  path: string;
  rank: string | null;
  rank_level: 1 | 2 | 3 | 4 | 5 | 6 | 7 | null;
  designation: string | null;
  additionalCharge?: boolean;
}

/** Launch token payload (contract LaunchTokenClaims; LLD FR-015 D-2). */
export interface LaunchClaims {
  u: string; // username
  d: string; // display name
  p: string; // persona
  t: string; // tenant id
  a: string; // audience (destination app slug)
  e: number; // expiry, epoch ms
  n: string; // single-use nonce (= jti)
  j: string[]; // scope paths (FR-008)
  postings: PostingClaim[]; // FR-008
  at?: number; // epoch s of the last TOTP verification (step-up, WP-5)
  sa?: "report_publish"; // step-up action (WP-5)
}

export interface DelegationClaims {
  iss: string;
  sub: string;
  aud: Audience;
  iat: number;
  exp: number;
  jti: string;
  jurisdiction: string[];
  postings: PostingClaim[];
  roles: string[];
}

export interface VerifiedPrincipal {
  username: string;
  source: "session" | "delegation";
  scopePaths: string[];
  postings: PostingClaim[];
  roles: string[];
  jti?: string;
}

/** Private signing key — exists in platform-api only. */
export interface PlatformSigningKey {
  key: CryptoKey;
  kid: string;
  publicJwk: JWK;
}

/** Misconfiguration; the message names the variable only, never its value. */
export class ConfigError extends Error {
  readonly variable: string;
  constructor(variable: string) {
    super(`${variable} missing or invalid`);
    this.name = "ConfigError";
    this.variable = variable;
  }
}

export type PlatformTokenErrorCode =
  | "PLATFORM_SSO_TOKEN_INVALID"
  | "PLATFORM_SSO_NOT_CONFIGURED"
  | "DELEGATION_TOKEN_INVALID"
  | "DELEGATION_TOKEN_EXPIRED"
  | "DELEGATION_TOKEN_AUDIENCE";

export class PlatformTokenError extends Error {
  readonly code: PlatformTokenErrorCode;
  constructor(code: PlatformTokenErrorCode) {
    super(code);
    this.name = "PlatformTokenError";
    this.code = code;
  }
}

const PRIVATE_JWK_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "k", "oth"];

function isEd25519PublicShape(jwk: unknown): jwk is { kty: "OKP"; crv: "Ed25519"; x: string; kid: string } {
  if (!jwk || typeof jwk !== "object") return false;
  const k = jwk as Record<string, unknown>;
  return (
    k.kty === "OKP" &&
    k.crv === "Ed25519" &&
    typeof k.x === "string" &&
    k.x.length > 0 &&
    typeof k.kid === "string" &&
    k.kid.length > 0
  );
}

function hasPrivateMembers(jwk: Record<string, unknown>): boolean {
  return PRIVATE_JWK_MEMBERS.some((m) => m in jwk);
}

/** Public members only: {kty, crv, x, kid, alg:'EdDSA', use:'sig'}. */
export function publicJwkOf(jwk: { x: string; kid: string }): JWK {
  return { kty: "OKP", crv: "Ed25519", x: jwk.x, kid: jwk.kid, alg: "EdDSA", use: "sig" };
}

/**
 * PLATFORM_TOKEN_SIGNING_KEY: JSON JWK {kty:'OKP', crv:'Ed25519', d, x, kid}. Missing, malformed, non-Ed25519, without kid,
 * or whose d does not match x → ConfigError (message names the variable only).
 */
export async function loadSigningKey(
  jwkJson: string | undefined,
  variable = "PLATFORM_TOKEN_SIGNING_KEY",
): Promise<PlatformSigningKey> {
  if (!jwkJson || !jwkJson.trim()) throw new ConfigError(variable);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jwkJson);
  } catch {
    throw new ConfigError(variable);
  }
  if (!isEd25519PublicShape(parsed)) throw new ConfigError(variable);
  const raw = parsed as Record<string, unknown>;
  if (typeof raw.d !== "string" || raw.d.length === 0) throw new ConfigError(variable);
  const publicJwk = publicJwkOf(parsed);
  let key: CryptoKey;
  let verifyKey: CryptoKey;
  try {
    key = (await importJWK({ kty: "OKP", crv: "Ed25519", x: parsed.x, d: raw.d }, "EdDSA")) as CryptoKey;
    verifyKey = (await importJWK({ kty: "OKP", crv: "Ed25519", x: parsed.x }, "EdDSA")) as CryptoKey;
  } catch {
    throw new ConfigError(variable);
  }
  // Self-test: the private part must belong to the published public part, or every token would fail verification.
  try {
    const probe = await new SignJWT({ probe: true })
      .setProtectedHeader({ alg: "EdDSA", kid: parsed.kid, typ: "JWT" })
      .sign(key);
    await jwtVerify(probe, verifyKey, { algorithms: ["EdDSA"] });
  } catch {
    throw new ConfigError(variable);
  }
  return { key, kid: parsed.kid, publicJwk };
}

/**
 * JWKS served by platform-api: the current public key plus at most one previous key
 * (PLATFORM_TOKEN_PREVIOUS_PUBLIC_KEYS, JSON array of public JWKs). More than one previous key, private members,
 * a non-Ed25519 key, a missing kid or a duplicate kid → ConfigError.
 */
export function buildJwks(
  current: JWK,
  previousJson: string | undefined,
  variable = "PLATFORM_TOKEN_PREVIOUS_PUBLIC_KEYS",
): { keys: JWK[] } {
  if (!isEd25519PublicShape(current)) throw new ConfigError("PLATFORM_TOKEN_SIGNING_KEY");
  const keys: JWK[] = [publicJwkOf(current)];
  if (previousJson && previousJson.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(previousJson);
    } catch {
      throw new ConfigError(variable);
    }
    if (!Array.isArray(parsed) || parsed.length > 1) throw new ConfigError(variable);
    for (const entry of parsed) {
      if (!isEd25519PublicShape(entry) || hasPrivateMembers(entry as Record<string, unknown>)) {
        throw new ConfigError(variable);
      }
      if (keys.some((k) => k.kid === entry.kid)) throw new ConfigError(variable);
      keys.push(publicJwkOf(entry));
    }
  }
  return { keys };
}

/** Mints a launch JWS (header {alg:'EdDSA', kid, typ:'JWT'}; iss platform-api, aud a, exp = iat + 60, jti = n). */
export async function mintLaunchToken(
  c: Omit<LaunchClaims, "e" | "n">,
  sk: PlatformSigningKey,
  now: Date,
): Promise<{ token: string; nonce: string; exp: number }> {
  const nonce = randomUUID();
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + LAUNCH_TOKEN_TTL_SECONDS;
  const payload: LaunchClaims = {
    u: c.u,
    d: c.d,
    p: c.p,
    t: c.t,
    a: c.a,
    e: now.getTime() + LAUNCH_TOKEN_TTL_SECONDS * 1000,
    n: nonce,
    j: [...c.j],
    postings: c.postings.map((p) => ({ ...p })),
  };
  if (typeof c.at === "number") payload.at = c.at;
  if (c.sa) payload.sa = c.sa;
  const token = await new SignJWT(payload as unknown as JWTPayload)
    .setProtectedHeader({ alg: "EdDSA", kid: sk.kid, typ: LAUNCH_TOKEN_TYP })
    .setIssuer(PLATFORM_TOKEN_ISSUER)
    .setAudience(c.a)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .setJti(nonce)
    .sign(sk.key);
  return { token, nonce, exp };
}

/**
 * Delegation token (SU-DELEGATION-TOKEN session mode): sub = username, jurisdiction = posting paths, postings, roles.
 * EdDSA only; signed by platform-api only.
 */
export async function mintDelegationToken(
  subject: { username: string; postings: PostingClaim[]; roles: string[] },
  aud: Audience,
  signingKey: CryptoKey,
  kid: string,
  now: Date,
  ttlSeconds = DELEGATION_TOKEN_TTL_SECONDS,
): Promise<{ token: string; expiresIn: number; jti: string }> {
  const ttl = Math.min(Math.max(1, Math.floor(ttlSeconds)), DELEGATION_TOKEN_TTL_SECONDS);
  const iat = Math.floor(now.getTime() / 1000);
  const jti = randomUUID();
  const token = await new SignJWT({
    jurisdiction: subject.postings.map((p) => p.path),
    postings: subject.postings.map((p) => ({ ...p })),
    roles: [...subject.roles],
  })
    .setProtectedHeader({ alg: "EdDSA", kid, typ: DELEGATION_TOKEN_TYP })
    .setIssuer(PLATFORM_TOKEN_ISSUER)
    .setSubject(subject.username)
    .setAudience(aud)
    .setIssuedAt(iat)
    .setExpirationTime(iat + ttl)
    .setJti(jti)
    .sign(signingKey);
  return { token, expiresIn: ttl, jti };
}

/** TTL cap of an exchanged app-audience token (API-PLAT-009: min(300 s, subject exp - now)). */
export const EXCHANGED_DELEGATION_TTL_SECONDS = 300;
/** Audiences an exchange may mint (session mode mints aud = kavach only; Gate C att. 2 F-010). */
export const EXCHANGE_AUDIENCES: readonly Audience[] = ["dopams", "forensic", "social-media"];

/**
 * Token exchange (SU-DELEGATION-TOKEN exchangeDelegationToken, minting half; RFC 8693-style): the caller (platform-api)
 * has ALREADY verified the kavach-api service credential and the aud=kavach subject token. Copies sub, jurisdiction,
 * postings and roles unchanged (no widening, postings are not re-read); exp = min(iat + 300, subject exp).
 * A subject with no remaining lifetime → DELEGATION_TOKEN_EXPIRED.
 */
export async function mintExchangedDelegationToken(
  subject: Pick<DelegationClaims, "sub" | "exp" | "jurisdiction" | "postings" | "roles">,
  aud: Audience,
  signingKey: CryptoKey,
  kid: string,
  now: Date,
): Promise<{ token: string; expiresIn: number; jti: string }> {
  if (!EXCHANGE_AUDIENCES.includes(aud)) throw new PlatformTokenError("DELEGATION_TOKEN_AUDIENCE");
  const iat = Math.floor(now.getTime() / 1000);
  const exp = Math.min(iat + EXCHANGED_DELEGATION_TTL_SECONDS, Math.floor(subject.exp));
  if (exp <= iat) throw new PlatformTokenError("DELEGATION_TOKEN_EXPIRED");
  const jti = randomUUID();
  const token = await new SignJWT({
    jurisdiction: [...subject.jurisdiction],
    postings: subject.postings.map((p) => ({ ...p })),
    roles: [...subject.roles],
  })
    .setProtectedHeader({ alg: "EdDSA", kid, typ: DELEGATION_TOKEN_TYP })
    .setIssuer(PLATFORM_TOKEN_ISSUER)
    .setSubject(subject.sub)
    .setAudience(aud)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .setJti(jti)
    .sign(signingKey);
  return { token, expiresIn: exp - iat, jti };
}

export type JwksResolver = ReturnType<typeof createLocalJWKSet> | ReturnType<typeof createRemoteJWKSet>;

const remoteResolvers = new WeakSet<object>();

/**
 * PLATFORM_TOKEN_PUBLIC_KEYS ({keys:[...]} JSON, public members only) wins → local JWKS; else PLATFORM_TOKEN_JWKS_URL →
 * remote JWKS cached cacheSeconds (default 300 s), refetch cooldown 30 s; neither → null (exchange answers 503).
 * Malformed PLATFORM_TOKEN_PUBLIC_KEYS or a URL that does not parse → ConfigError (fail closed at startup).
 */
export function createJwksResolver(opts: {
  publicKeysJson?: string;
  jwksUrl?: string;
  cacheSeconds?: number;
  /** defaults to process.env.NODE_ENV */
  nodeEnv?: string;
}): JwksResolver | null {
  if (opts.publicKeysJson && opts.publicKeysJson.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(opts.publicKeysJson);
    } catch {
      throw new ConfigError("PLATFORM_TOKEN_PUBLIC_KEYS");
    }
    const list = (parsed as { keys?: unknown })?.keys;
    if (!Array.isArray(list) || list.length === 0) throw new ConfigError("PLATFORM_TOKEN_PUBLIC_KEYS");
    const keys: JWK[] = [];
    for (const entry of list) {
      if (!isEd25519PublicShape(entry) || hasPrivateMembers(entry as Record<string, unknown>)) {
        throw new ConfigError("PLATFORM_TOKEN_PUBLIC_KEYS");
      }
      keys.push(publicJwkOf(entry));
    }
    return createLocalJWKSet({ keys });
  }
  if (opts.jwksUrl && opts.jwksUrl.trim()) {
    let url: URL;
    try {
      url = new URL(opts.jwksUrl);
    } catch {
      throw new ConfigError("PLATFORM_TOKEN_JWKS_URL");
    }
    if (!isAllowedJwksUrl(url, "nodeEnv" in opts ? opts.nodeEnv : process.env.NODE_ENV)) throw new ConfigError("PLATFORM_TOKEN_JWKS_URL");
    const seconds =
      typeof opts.cacheSeconds === "number" && Number.isFinite(opts.cacheSeconds) && opts.cacheSeconds > 0
        ? opts.cacheSeconds
        : DEFAULT_JWKS_CACHE_SECONDS;
    const resolver = createRemoteJWKSet(url, {
      cacheMaxAge: seconds * 1000,
      cooldownDuration: 30_000,
      timeoutDuration: 5_000,
    });
    remoteResolvers.add(resolver);
    return resolver;
  }
  return null;
}

/**
 * Security review M-3: the JWKS is fetched over https. Plain http is accepted only in development/test and only for a
 * loopback host or a single-label service name on the local container network (e.g. http://platform-api:8080 in the
 * local compose stack); never in production, staging or with NODE_ENV unset. Credentials in the URL are refused.
 */
export function isAllowedJwksUrl(url: URL, nodeEnv: string | undefined): boolean {
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  if (nodeEnv !== "development" && nodeEnv !== "test") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || /^[a-z0-9-]+$/i.test(host);
}

/** "static" | "remote" for the startup log line ([AUTH] jwks=...). */
export function jwksResolverKind(resolver: JwksResolver | null): "static" | "remote" | "none" {
  if (!resolver) return "none";
  return remoteResolvers.has(resolver) ? "remote" : "static";
}

function assertEdDsaHeader(token: string, invalid: PlatformTokenErrorCode, typ: string): void {
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    throw new PlatformTokenError(invalid);
  }
  if (header.alg !== "EdDSA" || typeof header.kid !== "string" || header.kid.length === 0 || header.typ !== typ) {
    throw new PlatformTokenError(invalid);
  }
}

/** JWKS could not be obtained (remote fetch failed / timed out / bad JWKS document) — not a token defect. */
function isKeySourceFailure(err: unknown, resolver: JwksResolver): boolean {
  if (err instanceof joseErrors.JWKSTimeout || err instanceof joseErrors.JWKSInvalid) return true;
  if (!remoteResolvers.has(resolver)) return false;
  if (!(err instanceof joseErrors.JOSEError)) return true; // fetch() network failure (TypeError)
  return err.code === "ERR_JOSE_GENERIC"; // non-200 JWKS response
}

function isStringArray(value: unknown, max: number, re?: RegExp): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every((v) => typeof v === "string" && (!re || re.test(v)))
  );
}

function isPostingArray(value: unknown): value is PostingClaim[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_SCOPE_ENTRIES &&
    value.every((p) => !!p && typeof p === "object" && typeof (p as PostingClaim).path === "string" && NODE_PATH_RE.test((p as PostingClaim).path))
  );
}

function launchClaimsOf(payload: JWTPayload, expectedAud: string, now: Date): LaunchClaims {
  const invalid = () => new PlatformTokenError("PLATFORM_SSO_TOKEN_INVALID");
  const p = payload as Record<string, unknown>;
  if (p.a !== expectedAud) throw invalid();
  if (typeof p.u !== "string" || p.u.length === 0 || p.u.length > 255) throw invalid();
  if (typeof p.n !== "string" || p.n.length < 16 || p.n.length > 128) throw invalid();
  if (p.jti !== p.n) throw invalid();
  // e is the same expiry in ms; the D-2 5 s clock tolerance applies to it as to exp (TC-010).
  if (typeof p.e !== "number" || !Number.isFinite(p.e) || p.e + LAUNCH_CLOCK_TOLERANCE_SECONDS * 1000 <= now.getTime()) {
    throw invalid();
  }
  for (const field of ["d", "p", "t"]) {
    if (typeof p[field] !== "string") throw invalid();
  }
  if (!isStringArray(p.j, MAX_SCOPE_ENTRIES, NODE_PATH_RE)) throw invalid();
  if (!isPostingArray(p.postings)) throw invalid();
  if (p.at !== undefined && (typeof p.at !== "number" || !Number.isInteger(p.at))) throw invalid();
  if (p.sa !== undefined && p.sa !== "report_publish") throw invalid();
  const claims: LaunchClaims = {
    u: p.u,
    d: p.d as string,
    p: p.p as string,
    t: p.t as string,
    a: p.a as string,
    e: p.e,
    n: p.n,
    j: p.j,
    postings: p.postings,
  };
  if (typeof p.at === "number") claims.at = p.at;
  if (p.sa === "report_publish") claims.sa = "report_publish";
  return claims;
}

function delegationClaimsOf(payload: JWTPayload): DelegationClaims {
  const invalid = () => new PlatformTokenError("DELEGATION_TOKEN_INVALID");
  const p = payload as Record<string, unknown>;
  if (typeof p.sub !== "string" || p.sub.length === 0) throw invalid();
  if (typeof p.jti !== "string" || p.jti.length < 16) throw invalid();
  if (typeof p.iat !== "number" || typeof p.exp !== "number") throw invalid();
  if (!isStringArray(p.jurisdiction, MAX_SCOPE_ENTRIES, NODE_PATH_RE)) throw invalid();
  if (!isPostingArray(p.postings)) throw invalid();
  if (!isStringArray(p.roles, MAX_SCOPE_ENTRIES)) throw invalid();
  return {
    iss: p.iss as string,
    sub: p.sub,
    aud: p.aud as Audience,
    iat: p.iat,
    exp: p.exp,
    jti: p.jti,
    jurisdiction: p.jurisdiction,
    postings: p.postings,
    roles: p.roles,
  };
}

export function verifyPlatformToken(
  token: string,
  o: { kind: "launch"; expectedAud: string; jwks: JwksResolver; now: Date },
): Promise<LaunchClaims>;
export function verifyPlatformToken(
  token: string,
  o: { kind: "delegation"; expectedAud: string; jwks: JwksResolver; now: Date },
): Promise<DelegationClaims>;
/**
 * 1. decodeProtectedHeader: alg !== 'EdDSA', no kid or the wrong typ → invalid (before any key lookup or signature check).
 * 2. jwtVerify pinned to EdDSA, issuer platform-api, audience, typ launch+jwt / dlg+jwt, clock tolerance 5 s / 30 s,
 *    maxTokenAge 65 s / 930 s. JWKS unobtainable (no cached key) → PLATFORM_SSO_NOT_CONFIGURED (both kinds);
 *    launch: anything else → PLATFORM_SSO_TOKEN_INVALID.
 *    Delegation: expired → DELEGATION_TOKEN_EXPIRED; audience → DELEGATION_TOKEN_AUDIENCE; else DELEGATION_TOKEN_INVALID.
 * 3. Payload shape checks.
 */
export async function verifyPlatformToken(
  token: string,
  o: { kind: "launch" | "delegation"; expectedAud: string; jwks: JwksResolver; now: Date },
): Promise<LaunchClaims | DelegationClaims> {
  const launch = o.kind === "launch";
  const expectedTyp = launch ? LAUNCH_TOKEN_TYP : DELEGATION_TOKEN_TYP;
  const invalidCode: PlatformTokenErrorCode = launch ? "PLATFORM_SSO_TOKEN_INVALID" : "DELEGATION_TOKEN_INVALID";
  if (typeof token !== "string" || token.length === 0) throw new PlatformTokenError(invalidCode);
  assertEdDsaHeader(token, invalidCode, expectedTyp);
  let payload: JWTPayload;
  try {
    const result = await jwtVerify(token, o.jwks, {
      algorithms: ["EdDSA"],
      issuer: PLATFORM_TOKEN_ISSUER,
      audience: o.expectedAud,
      typ: expectedTyp,
      currentDate: o.now,
      clockTolerance: launch ? LAUNCH_CLOCK_TOLERANCE_SECONDS : DELEGATION_CLOCK_TOLERANCE_SECONDS,
      maxTokenAge: launch ? LAUNCH_MAX_TOKEN_AGE_SECONDS : DELEGATION_MAX_TOKEN_AGE_SECONDS,
      requiredClaims: ["iss", "aud", "iat", "exp", "jti"],
    });
    payload = result.payload;
  } catch (err) {
    // JWKS unobtainable (no cached key) → 503 for both kinds (security review L-5); never a token verdict.
    if (isKeySourceFailure(err, o.jwks)) throw new PlatformTokenError("PLATFORM_SSO_NOT_CONFIGURED");
    if (launch) throw new PlatformTokenError(invalidCode);
    if (err instanceof joseErrors.JWTExpired) throw new PlatformTokenError("DELEGATION_TOKEN_EXPIRED");
    if (err instanceof joseErrors.JWTClaimValidationFailed && err.claim === "aud") {
      throw new PlatformTokenError("DELEGATION_TOKEN_AUDIENCE");
    }
    throw new PlatformTokenError(invalidCode);
  }
  return launch ? launchClaimsOf(payload, o.expectedAud, o.now) : delegationClaimsOf(payload);
}

/**
 * kavach SSO exchange (LLD FR-015 §2.3a step 2; FR-008 §6.2): verifies the aud=<expectedAud> delegation token delivered
 * with the launch token and also returns its expiry, so kavach-api keeps the raw token server-side no longer than it is
 * valid (delegation-store, ≤ 900 s). Same verification and error codes as verifyDelegationToken.
 */
export async function verifyDelegationForExchange(
  token: string,
  expectedAud: Audience,
  jwks: JwksResolver,
  now: Date,
): Promise<{ principal: VerifiedPrincipal; expMs: number }> {
  const claims = await verifyPlatformToken(token, { kind: "delegation", expectedAud, jwks, now });
  return {
    principal: {
      username: claims.sub,
      source: "delegation",
      scopePaths: [...claims.jurisdiction],
      postings: claims.postings,
      roles: claims.roles,
      jti: claims.jti,
    },
    expMs: claims.exp * 1000,
  };
}

/** Verifies an aud=<expectedAud> delegation token and returns the principal (claims copied unchanged). */
export async function verifyDelegationToken(
  token: string,
  expectedAud: Audience,
  jwks: JwksResolver,
  now: Date,
): Promise<VerifiedPrincipal> {
  const claims = await verifyPlatformToken(token, { kind: "delegation", expectedAud, jwks, now });
  return {
    username: claims.sub,
    source: "delegation",
    scopePaths: [...claims.jurisdiction],
    postings: claims.postings,
    roles: claims.roles,
    jti: claims.jti,
  };
}
