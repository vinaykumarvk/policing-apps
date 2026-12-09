// Test-only platform access tokens (ADR-006 P1-05). Domain suites authenticate by minting an at+jwt with a key
// generated at run time (G-P1-005: no key literal is committed); the public half reaches the app through
// PLATFORM_TOKEN_PUBLIC_KEYS, exactly as the platform JWKS does in a deployment.
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { mintAccessToken, type PlatformSigningKey } from "@policing-platform/authz";

export interface TestPlatformKey {
  signingKey: PlatformSigningKey;
  publicKeysJson: string;
}

/** Tenant of test tokens: not the AP tenant, so an empty node list keeps the legacy unit data scope. */
export const TEST_TOKEN_TENANT = "test";

const GLOBAL_KEY = Symbol.for("puda.api-core.testPlatformKey");
type KeyHolder = { [GLOBAL_KEY]?: Promise<TestPlatformKey> };

async function generate(): Promise<TestPlatformKey> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const kid = `test-${Math.random().toString(36).slice(2, 10)}`;
  const pub = await exportJWK(publicKey);
  const publicJwk = { kty: "OKP", crv: "Ed25519", x: pub.x, kid, alg: "EdDSA", use: "sig" };
  return {
    signingKey: { key: privateKey as CryptoKey, kid, publicJwk },
    publicKeysJson: JSON.stringify({ keys: [publicJwk] }),
  };
}

/**
 * One key per test process. Makes sure PLATFORM_TOKEN_PUBLIC_KEYS contains its public key (every call, so a test that
 * unstubbed env gets it back); keys a suite stubbed in are kept. Call it before building the app, because the app
 * reads the JWKS when it is built.
 */
export async function ensureTestPlatformKey(): Promise<TestPlatformKey> {
  const holder = globalThis as KeyHolder;
  holder[GLOBAL_KEY] ??= generate();
  const key = await holder[GLOBAL_KEY]!;
  let keys: Array<{ kid?: string }> = [];
  try {
    const parsed = JSON.parse(process.env.PLATFORM_TOKEN_PUBLIC_KEYS ?? "{}");
    if (Array.isArray(parsed.keys)) keys = parsed.keys;
  } catch {
    keys = [];
  }
  if (!keys.some((k) => k?.kid === key.signingKey.kid)) {
    process.env.PLATFORM_TOKEN_PUBLIC_KEYS = JSON.stringify({ keys: [...keys, key.signingKey.publicJwk] });
  }
  return key;
}

export interface TestAccessTokenInput {
  audience: string;
  /** Platform user id; domain suites use the actor's user_account.user_id. */
  sub: string;
  username: string;
  roles: string[];
  tenant?: string;
  nodes?: string[];
  postings?: Array<{ path: string; rank?: string | null; rank_level?: number | null; designation?: string | null; additionalCharge?: boolean }>;
  sid?: string;
  /** Epoch seconds of the last platform TOTP re-verification (D-P1-5). */
  stepupAt?: number;
  /** Epoch seconds of the interactive login; default iat - 60. */
  authTime?: number;
}

/** Mints an at+jwt for `input.audience` with the process test key (authz mintAccessToken, 300 s lifetime). */
export async function mintTestAccessToken(input: TestAccessTokenInput, now: Date = new Date()): Promise<string> {
  const { signingKey } = await ensureTestPlatformKey();
  const nowS = Math.floor(now.getTime() / 1000);
  const claims: Record<string, unknown> = {
    aud: input.audience,
    sub: input.sub,
    preferred_username: input.username,
    roles: [...new Set(input.roles)],
    scope: { tenant: input.tenant ?? TEST_TOKEN_TENANT, nodes: input.nodes ?? [] },
    postings: input.postings ?? [],
    sid: input.sid ?? crypto.randomUUID(),
    auth_time: input.authTime ?? Math.max(0, nowS - 60),
  };
  if (input.stepupAt !== undefined) claims.stepup_at = input.stepupAt;
  const { token } = await mintAccessToken(signingKey, claims as never, now);
  return token;
}

/**
 * Credentials a domain must refuse, for `input` (an otherwise valid actor): expired, issued for another audience,
 * signed by an unknown key, a launch+jwt, a dlg+jwt and a legacy HS256 session token signed with `legacySecret`.
 */
export async function refusedTestTokens(input: TestAccessTokenInput, legacySecret: string) {
  const { signingKey } = await ensureTestPlatformKey();
  const nowS = Math.floor(Date.now() / 1000);
  const payload = {
    iss: "platform-api", aud: input.audience, sub: input.sub, preferred_username: input.username, roles: input.roles,
    scope: { tenant: TEST_TOKEN_TENANT, nodes: [] }, postings: [], sid: crypto.randomUUID(), auth_time: nowS - 60,
    jti: crypto.randomUUID(),
  };
  const sign = (typ: string, key: CryptoKey = signingKey.key, kid = signingKey.kid) =>
    new SignJWT(payload).setProtectedHeader({ alg: "EdDSA", kid, typ }).setIssuedAt(nowS).setExpirationTime(nowS + 60).sign(key);
  const other = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const otherAudience = input.audience === "forensic" ? "dopams" : "forensic";
  return {
    expired: await mintTestAccessToken(input, new Date(Date.now() - 20 * 60 * 1000)),
    otherAudience: await mintTestAccessToken({ ...input, audience: otherAudience }),
    unknownKey: await sign("at+jwt", other.privateKey as CryptoKey),
    launch: await sign("launch+jwt"),
    delegation: await sign("dlg+jwt"),
    legacySession: await new SignJWT({ userId: input.sub, userType: "OFFICER", roles: input.roles, jti: crypto.randomUUID() })
      .setProtectedHeader({ alg: "HS256" }).setIssuedAt(nowS).setExpirationTime(nowS + 3600)
      .sign(new TextEncoder().encode(legacySecret)),
  };
}
