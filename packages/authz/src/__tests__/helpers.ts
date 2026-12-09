// TEST-ONLY helpers for platform tokens (LLD FR-015-tests.md Setup). Every key is generated per run in memory;
// only the public JWK is ever exposed (PLATFORM_TOKEN_PUBLIC_KEYS). Nothing here is used by production code.
import { randomUUID } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair, type JWK, type JWTPayload } from "jose";
import type { PostingClaim } from "../delegation";

/**
 * Payload of the retired FR-015 launch token (launch+jwt; removed from production by ADR-006 P1-07). Kept here only to
 * build hostile fixtures: every verifier must refuse such a token.
 */
export interface LaunchClaims {
  u: string;
  d: string;
  p: string;
  t: string;
  a: string;
  e: number;
  n: string;
  j: string[];
  postings: PostingClaim[];
  at?: number;
  sa?: "report_publish";
}

export interface TestKeyPair {
  kid: string;
  privateKey: CryptoKey;
  /** Public members only — safe to put in PLATFORM_TOKEN_PUBLIC_KEYS. */
  publicJwk: JWK;
  /** Full private JWK JSON (for loadSigningKey tests inside the test process only; never logged or written). */
  privateJwkJson: () => Promise<string>;
}

export async function generateTestKeyPair(kid = `test-${randomUUID()}`): Promise<TestKeyPair> {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const pub = await exportJWK(publicKey);
  const publicJwk: JWK = { kty: "OKP", crv: "Ed25519", x: pub.x, kid, alg: "EdDSA", use: "sig" };
  return {
    kid,
    privateKey: privateKey as CryptoKey,
    publicJwk,
    privateJwkJson: async () => JSON.stringify({ ...(await exportJWK(privateKey)), kid }),
  };
}

/** {"keys":[...]} for PLATFORM_TOKEN_PUBLIC_KEYS. */
export function publicKeysJson(...pairs: Array<Pick<TestKeyPair, "publicJwk">>): string {
  return JSON.stringify({ keys: pairs.map((p) => p.publicJwk) });
}

/** A launch-claim body with sensible defaults; e/n/exp derived from `now`. */
export function launchClaims(
  overrides: Partial<LaunchClaims> & { a: string },
  now: Date = new Date(),
): LaunchClaims {
  const n = overrides.n ?? randomUUID();
  return {
    u: "admin",
    d: "Test User",
    p: "platform_admin",
    t: "test-tenant",
    e: now.getTime() + 60_000,
    n,
    j: [],
    postings: [],
    ...overrides,
  };
}

export interface SignOptions {
  key: CryptoKey | Uint8Array;
  kid?: string | null; // null → no kid header
  alg?: string; // default EdDSA
  header?: Record<string, unknown>;
  iss?: string;
  aud?: string;
  iat?: number; // epoch s
  exp?: number; // epoch s
  jti?: string | null;
}

/**
 * Signs a launch token exactly like platform-api (header alg/kid/typ, iss, aud = a, exp = iat + 60, jti = n) unless an
 * option overrides it — overrides build the negative fixtures (wrong alg, no kid, foreign key, expired …).
 */
export async function signLaunch(claims: LaunchClaims, o: SignOptions): Promise<string> {
  const iat = o.iat ?? Math.floor(claims.e / 1000) - 60;
  const exp = o.exp ?? iat + 60;
  const header: Record<string, unknown> = { alg: o.alg ?? "EdDSA", typ: "launch+jwt", ...(o.header ?? {}) };
  if (o.kid !== null) header.kid = o.kid ?? "test-kid";
  const jwt = new SignJWT(claims as unknown as JWTPayload)
    .setProtectedHeader(header as { alg: string })
    .setIssuer(o.iss ?? "platform-api")
    .setAudience(o.aud ?? claims.a)
    .setIssuedAt(iat)
    .setExpirationTime(exp);
  if (o.jti !== null) jwt.setJti(o.jti ?? claims.n);
  return jwt.sign(o.key);
}

/** Unsigned `alg: none` token (jose refuses to produce one, so it is assembled by hand). */
export function unsignedToken(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: "none", typ: "launch+jwt", kid: "test-kid" }): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${b64(header)}.${b64(payload)}.`;
}

/** The pre-R1 shared-secret format `base64url(JSON).base64url(HMAC)` — must be rejected as a forgery. */
export function legacyHmacShapedToken(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${Buffer.from(randomUUID()).toString("base64url")}`;
}

/** Flip one character in the payload segment (signature no longer matches). */
export function tamperPayload(token: string): string {
  const [h, p, s] = token.split(".");
  const decoded = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as Record<string, unknown>;
  decoded.u = `${String(decoded.u)}x`;
  return `${h}.${Buffer.from(JSON.stringify(decoded)).toString("base64url")}.${s}`;
}
