// SU-DELEGATION-TOKEN (LLD FR-015 WP-1 §2.1; FR-015-tests TC-001, TC-002, TC-009..TC-016, TC-019, TC-020 unit level;
// TS-FR012-INT-02 SIGNING clause). Keys are generated per run; only public JWKs leave the key pair.
import { createServer } from "node:net";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ConfigError,
  PlatformTokenError,
  buildJwks,
  createJwksResolver,
  jwksResolverKind,
  loadSigningKey,
  mintDelegationToken,
  mintLaunchToken,
  verifyDelegationToken,
  verifyPlatformToken,
  type JwksResolver,
} from "../delegation";
import {
  generateTestKeyPair,
  launchClaims,
  legacyHmacShapedToken,
  publicKeysJson,
  signLaunch,
  tamperPayload,
  unsignedToken,
  type TestKeyPair,
} from "./helpers";

const NOW = new Date("2026-12-02T10:00:00Z");

let current: TestKeyPair;
let foreign: TestKeyPair; // different key, SAME kid (forgery fixture)
let other: TestKeyPair;
let jwks: JwksResolver;

beforeAll(async () => {
  current = await generateTestKeyPair();
  foreign = await generateTestKeyPair(current.kid);
  other = await generateTestKeyPair();
  jwks = createJwksResolver({ publicKeysJson: publicKeysJson(current) })!;
});

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toBeInstanceOf(PlatformTokenError);
  await expect(p).rejects.toMatchObject({ code });
}

const verifyLaunch = (token: string, aud = "dopams", now = NOW, resolver = jwks) =>
  verifyPlatformToken(token, { kind: "launch", expectedAud: aud, jwks: resolver, now });

describe("TC-001 loadSigningKey", () => {
  it("loads a valid Ed25519 private JWK with kid and exposes only public members", async () => {
    const sk = await loadSigningKey(await current.privateJwkJson());
    expect(sk.kid).toBe(current.kid);
    expect(sk.publicJwk).toEqual({ kty: "OKP", crv: "Ed25519", x: current.publicJwk.x, kid: current.kid, alg: "EdDSA", use: "sig" });
    expect(sk.publicJwk).not.toHaveProperty("d");
  });

  it("missing, malformed, RSA and kid-less keys → ConfigError naming the variable only", async () => {
    const full = JSON.parse(await current.privateJwkJson()) as Record<string, unknown>;
    const { kid: _kid, ...noKid } = full;
    const cases: Array<string | undefined> = [
      undefined,
      "",
      "{not json",
      JSON.stringify({ kty: "RSA", n: "AQAB", e: "AQAB", d: "AQAB", kid: "rsa-1" }),
      JSON.stringify(noKid),
      JSON.stringify({ ...full, d: undefined }),
      JSON.stringify({ ...full, x: foreign.publicJwk.x }), // private part does not match the public part
    ];
    for (const value of cases) {
      const err = await loadSigningKey(value).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toBe("PLATFORM_TOKEN_SIGNING_KEY missing or invalid");
      if (typeof full.d === "string") expect((err as Error).message).not.toContain(full.d);
    }
  });
});

describe("TC-002 buildJwks", () => {
  it("current + 1 previous → 2 keys with public members only", () => {
    const set = buildJwks(current.publicJwk, JSON.stringify([other.publicJwk]));
    expect(set.keys).toHaveLength(2);
    for (const k of set.keys) {
      expect(Object.keys(k).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x"]);
    }
  });

  it("current only when no previous key is configured", () => {
    expect(buildJwks(current.publicJwk, undefined).keys).toHaveLength(1);
  });

  it("current + 2 previous → ConfigError", async () => {
    const third = await generateTestKeyPair();
    expect(() => buildJwks(current.publicJwk, JSON.stringify([other.publicJwk, third.publicJwk]))).toThrow(ConfigError);
  });

  it("previous containing a private member (d) → ConfigError", async () => {
    const priv = JSON.parse(await other.privateJwkJson());
    expect(() => buildJwks(current.publicJwk, JSON.stringify([priv]))).toThrow(ConfigError);
  });

  it("malformed previous JSON and duplicate kid → ConfigError", () => {
    expect(() => buildJwks(current.publicJwk, "[")).toThrow(ConfigError);
    expect(() => buildJwks(current.publicJwk, JSON.stringify([current.publicJwk]))).toThrow(ConfigError);
  });
});

describe("createJwksResolver", () => {
  it("static keys win over the URL; neither → null", () => {
    const both = createJwksResolver({ publicKeysJson: publicKeysJson(current), jwksUrl: "http://127.0.0.1:9/jwks.json" });
    expect(jwksResolverKind(both)).toBe("static");
    expect(jwksResolverKind(createJwksResolver({ jwksUrl: "http://127.0.0.1:9/jwks.json" }))).toBe("remote");
    expect(createJwksResolver({})).toBeNull();
    expect(jwksResolverKind(null)).toBe("none");
  });

  it("refuses private members and malformed static keys (fail closed)", async () => {
    const priv = JSON.parse(await current.privateJwkJson());
    expect(() => createJwksResolver({ publicKeysJson: JSON.stringify({ keys: [priv] }) })).toThrow(ConfigError);
    expect(() => createJwksResolver({ publicKeysJson: "{" })).toThrow(ConfigError);
    expect(() => createJwksResolver({ publicKeysJson: JSON.stringify({ keys: [] }) })).toThrow(ConfigError);
  });
});

describe("mintLaunchToken (D-2 shape)", () => {
  it("header alg EdDSA + kid + typ; iss platform-api, aud, exp - iat = 60, jti = n, j, postings", async () => {
    const sk = await loadSigningKey(await current.privateJwkJson());
    const { token, nonce, exp } = await mintLaunchToken(
      { u: "admin", d: "Admin", p: "platform_admin", t: "ap-police", a: "dopams", j: ["ap.guntur"], postings: [] },
      sk,
      NOW,
    );
    expect(decodeProtectedHeader(token)).toEqual({ alg: "EdDSA", kid: current.kid, typ: "launch+jwt" });
    const p = decodeJwt(token);
    expect(p).toMatchObject({ iss: "platform-api", aud: "dopams", jti: nonce, n: nonce, u: "admin", j: ["ap.guntur"], postings: [] });
    expect(p.exp! - p.iat!).toBe(60);
    expect(p.exp).toBe(exp);
    expect(p.e).toBe(NOW.getTime() + 60_000);
    expect(nonce.length).toBeGreaterThanOrEqual(16);
    const verified = await verifyLaunch(token);
    expect(verified.u).toBe("admin");
    const second = await mintLaunchToken({ u: "admin", d: "", p: "", t: "", a: "dopams", j: [], postings: [] }, sk, NOW);
    expect(second.nonce).not.toBe(nonce);
  });
});

describe("verifyPlatformToken (launch)", () => {
  const sign = (claims = launchClaims({ a: "dopams" }, NOW), extra: Partial<Parameters<typeof signLaunch>[1]> = {}) =>
    signLaunch(claims, { key: current.privateKey, kid: current.kid, ...extra });

  it("accepts a valid token", async () => {
    const claims = await verifyLaunch(await sign());
    expect(claims).toMatchObject({ a: "dopams", u: "admin", j: [], postings: [] });
  });

  it("TC-009 expired by 6 s → PLATFORM_SSO_TOKEN_INVALID", async () => {
    const c = launchClaims({ a: "dopams", e: NOW.getTime() - 6000 }, NOW);
    await expectCode(verifyLaunch(await sign(c)), "PLATFORM_SSO_TOKEN_INVALID");
  });

  it("TC-010 expired by 4 s → accepted (5 s clock tolerance)", async () => {
    const c = launchClaims({ a: "dopams", e: NOW.getTime() - 4000 }, NOW);
    await expect(verifyLaunch(await sign(c))).resolves.toMatchObject({ a: "dopams" });
  });

  it("TC-011 wrong audience → PLATFORM_SSO_TOKEN_INVALID", async () => {
    const token = await sign();
    await expectCode(verifyLaunch(token, "forensic"), "PLATFORM_SSO_TOKEN_INVALID");
    await expectCode(verifyLaunch(token, "kavach"), "PLATFORM_SSO_TOKEN_INVALID");
    // payload a and registered aud must agree
    const mismatch = await sign(launchClaims({ a: "forensic" }, NOW), { aud: "dopams" });
    await expectCode(verifyLaunch(mismatch), "PLATFORM_SSO_TOKEN_INVALID");
  });

  it("TC-012 tampered payload → PLATFORM_SSO_TOKEN_INVALID", async () => {
    await expectCode(verifyLaunch(tamperPayload(await sign())), "PLATFORM_SSO_TOKEN_INVALID");
  });

  it("TC-013 HS256 forgery and the legacy shared-secret format → PLATFORM_SSO_TOKEN_INVALID", async () => {
    const claims = launchClaims({ a: "dopams" }, NOW);
    const hs = await signLaunch(claims, { key: new TextEncoder().encode("any-shared-secret-value-123456"), kid: current.kid, alg: "HS256" });
    await expectCode(verifyLaunch(hs), "PLATFORM_SSO_TOKEN_INVALID");
    await expectCode(verifyLaunch(legacyHmacShapedToken(claims as unknown as Record<string, unknown>)), "PLATFORM_SSO_TOKEN_INVALID");
  });

  it("TC-014 alg none, missing kid, unknown kid → PLATFORM_SSO_TOKEN_INVALID", async () => {
    const claims = launchClaims({ a: "dopams" }, NOW);
    const payload = { ...claims, iss: "platform-api", aud: "dopams", iat: Math.floor(NOW.getTime() / 1000), exp: Math.floor(NOW.getTime() / 1000) + 60, jti: claims.n };
    await expectCode(verifyLaunch(unsignedToken(payload)), "PLATFORM_SSO_TOKEN_INVALID");
    await expectCode(verifyLaunch(await sign(claims, { kid: null })), "PLATFORM_SSO_TOKEN_INVALID");
    await expectCode(verifyLaunch(await sign(claims, { kid: "unknown-kid" })), "PLATFORM_SSO_TOKEN_INVALID");
  });

  it("TC-015 foreign Ed25519 key with the same kid → PLATFORM_SSO_TOKEN_INVALID", async () => {
    const token = await signLaunch(launchClaims({ a: "dopams" }, NOW), { key: foreign.privateKey, kid: current.kid });
    await expectCode(verifyLaunch(token), "PLATFORM_SSO_TOKEN_INVALID");
  });

  it("TC-016 rotation: previous kid accepted while published, refused after removal", async () => {
    const token = await signLaunch(launchClaims({ a: "dopams" }, NOW), { key: other.privateKey, kid: other.kid });
    const withPrevious = createJwksResolver({ publicKeysJson: publicKeysJson(current, other) })!;
    await expect(verifyLaunch(token, "dopams", NOW, withPrevious)).resolves.toMatchObject({ a: "dopams" });
    await expectCode(verifyLaunch(token, "dopams", NOW, jwks), "PLATFORM_SSO_TOKEN_INVALID");
  });

  it("TC-020 truncated token and garbage → PLATFORM_SSO_TOKEN_INVALID (never a crash)", async () => {
    const token = await sign();
    await expectCode(verifyLaunch(token.slice(0, 40)), "PLATFORM_SSO_TOKEN_INVALID");
    await expectCode(verifyLaunch(token.slice(0, Math.floor(token.length / 2))), "PLATFORM_SSO_TOKEN_INVALID");
    await expectCode(verifyLaunch("x".repeat(20)), "PLATFORM_SSO_TOKEN_INVALID");
    await expectCode(verifyLaunch(""), "PLATFORM_SSO_TOKEN_INVALID");
  });

  it("payload checks: short nonce, jti ≠ n, bad scope path, wrong issuer → PLATFORM_SSO_TOKEN_INVALID", async () => {
    await expectCode(verifyLaunch(await sign(launchClaims({ a: "dopams", n: "short" }, NOW))), "PLATFORM_SSO_TOKEN_INVALID");
    await expectCode(verifyLaunch(await sign(undefined, { jti: "another-jti-value-0000" })), "PLATFORM_SSO_TOKEN_INVALID");
    await expectCode(verifyLaunch(await sign(launchClaims({ a: "dopams", j: ["AP; DROP"] }, NOW))), "PLATFORM_SSO_TOKEN_INVALID");
    await expectCode(verifyLaunch(await sign(undefined, { iss: "someone-else" })), "PLATFORM_SSO_TOKEN_INVALID");
    await expectCode(verifyLaunch(await sign(launchClaims({ a: "dopams", u: "" }, NOW))), "PLATFORM_SSO_TOKEN_INVALID");
  });

  it("TC-019 JWKS URL unreachable with no cached key → PLATFORM_SSO_NOT_CONFIGURED", async () => {
    const port = await closedPort();
    const remote = createJwksResolver({ jwksUrl: `http://127.0.0.1:${port}/api/v1/platform/.well-known/jwks.json` })!;
    await expectCode(verifyLaunch(await sign(), "dopams", NOW, remote), "PLATFORM_SSO_NOT_CONFIGURED");
  });

  it("errors never contain the token", async () => {
    const token = await sign();
    const err = await verifyLaunch(token, "forensic").catch((e: unknown) => e as Error);
    expect(String((err as Error).message)).not.toContain(token);
    expect(JSON.stringify(err)).not.toContain(token);
  });
});

describe("TS-FR012-INT-02 SIGNING clause — delegation tokens (EdDSA only)", () => {
  const subject = {
    username: "sp_guntur",
    postings: [{ path: "ap.guntur", rank: "SP", rank_level: 4 as const, designation: "Superintendent of Police, Guntur" }],
    roles: ["ap_sp"],
  };

  it("mints EdDSA (kid, typ) with sub, aud, jurisdiction = posting paths, ≤ 900 s, and verifies to a principal", async () => {
    const { token, expiresIn, jti } = await mintDelegationToken(subject, "kavach", current.privateKey, current.kid, NOW);
    expect(expiresIn).toBe(900);
    expect(decodeProtectedHeader(token)).toEqual({ alg: "EdDSA", kid: current.kid, typ: "dlg+jwt" });
    const p = decodeJwt(token);
    expect(p).toMatchObject({ iss: "platform-api", sub: "sp_guntur", aud: "kavach", jurisdiction: ["ap.guntur"], roles: ["ap_sp"], jti });
    expect(p.exp! - p.iat!).toBe(900);
    const principal = await verifyDelegationToken(token, "kavach", jwks, NOW);
    expect(principal).toEqual({ username: "sp_guntur", source: "delegation", scopePaths: ["ap.guntur"], postings: subject.postings, roles: ["ap_sp"], jti });
  });

  it("ttl is capped at 900 s", async () => {
    const { expiresIn } = await mintDelegationToken(subject, "kavach", current.privateKey, current.kid, NOW, 7200);
    expect(expiresIn).toBe(900);
  });

  it("expired (beyond 30 s skew) → DELEGATION_TOKEN_EXPIRED; within skew → accepted", async () => {
    const { token } = await mintDelegationToken(subject, "kavach", current.privateKey, current.kid, NOW, 60);
    await expectCode(verifyDelegationToken(token, "kavach", jwks, new Date(NOW.getTime() + 91_000)), "DELEGATION_TOKEN_EXPIRED");
    await expect(verifyDelegationToken(token, "kavach", jwks, new Date(NOW.getTime() + 85_000))).resolves.toMatchObject({ username: "sp_guntur" });
  });

  it("wrong audience → DELEGATION_TOKEN_AUDIENCE", async () => {
    const { token } = await mintDelegationToken(subject, "dopams", current.privateKey, current.kid, NOW);
    await expectCode(verifyDelegationToken(token, "kavach", jwks, NOW), "DELEGATION_TOKEN_AUDIENCE");
  });

  it("tampered, HS256, alg none, foreign key, no kid → DELEGATION_TOKEN_INVALID", async () => {
    const { token } = await mintDelegationToken(subject, "kavach", current.privateKey, current.kid, NOW);
    const [h, , s] = token.split(".");
    const widened = Buffer.from(JSON.stringify({ ...decodeJwt(token), jurisdiction: ["ap"] })).toString("base64url");
    await expectCode(verifyDelegationToken(`${h}.${widened}.${s}`, "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
    const hs = await signLaunch(launchClaims({ a: "kavach" }, NOW), { key: new TextEncoder().encode("shared-secret-shared-secret-32b!"), kid: current.kid, alg: "HS256" });
    await expectCode(verifyDelegationToken(hs, "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
    await expectCode(verifyDelegationToken(unsignedToken({ sub: "x", aud: "kavach" }), "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
    const forged = await mintDelegationToken(subject, "kavach", foreign.privateKey, current.kid, NOW);
    await expectCode(verifyDelegationToken(forged.token, "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
    const noKid = unsignedToken({ sub: "x" }, { alg: "EdDSA", typ: "dlg+jwt" });
    await expectCode(verifyDelegationToken(noKid, "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
  });

  it("a launch token is not a delegation token (no sub) → DELEGATION_TOKEN_INVALID", async () => {
    const launch = await signLaunch(launchClaims({ a: "kavach" }, NOW), { key: current.privateKey, kid: current.kid });
    await expectCode(verifyDelegationToken(launch, "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
  });
});

function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe("security review fixes (M-3, L-5, L-6, L-7)", () => {
  const nowS = Math.floor(NOW.getTime() / 1000);

  it("M-3 PLATFORM_TOKEN_JWKS_URL must be https in production; http only for loopback/service names in development/test", () => {
    const ok = (jwksUrl: string, nodeEnv: string | undefined) => {
      try {
        return createJwksResolver({ jwksUrl, nodeEnv }) !== null;
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        expect((err as Error).message).toBe("PLATFORM_TOKEN_JWKS_URL missing or invalid");
        return false;
      }
    };
    expect(ok("https://platform.example.gov/api/v1/platform/.well-known/jwks.json", "production")).toBe(true);
    expect(ok("http://platform.example.gov/api/v1/platform/.well-known/jwks.json", "production")).toBe(false);
    expect(ok("http://localhost:8080/jwks.json", "production")).toBe(false);
    expect(ok("http://platform-api:8080/jwks.json", "staging")).toBe(false);
    expect(ok("http://127.0.0.1:8080/jwks.json", undefined)).toBe(false);
    expect(ok("http://127.0.0.1:8080/jwks.json", "test")).toBe(true);
    expect(ok("http://localhost:8080/jwks.json", "development")).toBe(true);
    expect(ok("http://platform-api:8080/jwks.json", "development")).toBe(true);
    expect(ok("http://evil.example.com/jwks.json", "development")).toBe(false);
    expect(ok("https://user:pw@platform.example.gov/jwks.json", "production")).toBe(false);
    expect(ok("file:///etc/passwd", "test")).toBe(false);
  });

  it("L-5 delegation verification with an unreachable JWKS → PLATFORM_SSO_NOT_CONFIGURED (503), not a token verdict", async () => {
    const port = await closedPort();
    const remote = createJwksResolver({ jwksUrl: `http://127.0.0.1:${port}/jwks.json`, nodeEnv: "test" })!;
    const { token } = await mintDelegationToken({ username: "u1", postings: [], roles: [] }, "kavach", current.privateKey, current.kid, NOW);
    await expectCode(verifyDelegationToken(token, "kavach", remote, NOW), "PLATFORM_SSO_NOT_CONFIGURED");
  });

  it("L-6 maxTokenAge: a launch token issued more than 65 s ago is refused even if exp/e were stretched", async () => {
    const claims = launchClaims({ a: "dopams", e: NOW.getTime() + 30_000 }, NOW);
    const old = await signLaunch(claims, { key: current.privateKey, kid: current.kid, iat: nowS - 66, exp: nowS + 30 });
    await expectCode(verifyLaunch(old), "PLATFORM_SSO_TOKEN_INVALID");
    const fresh = await signLaunch(claims, { key: current.privateKey, kid: current.kid, iat: nowS - 64, exp: nowS + 30 });
    await expect(verifyLaunch(fresh)).resolves.toMatchObject({ a: "dopams" });
  });

  it("L-6 maxTokenAge: a delegation token issued more than 930 s ago is refused", async () => {
    const { token } = await mintDelegationToken({ username: "u1", postings: [], roles: [] }, "kavach", current.privateKey, current.kid, new Date(NOW.getTime() - 935_000), 900);
    // exp = iat + 900 → expired beyond the 30 s skew as well; either way refused as expired.
    await expectCode(verifyDelegationToken(token, "kavach", jwks, NOW), "DELEGATION_TOKEN_EXPIRED");
  });

  it("L-7 typ: launch tokens need typ launch+jwt, delegation tokens dlg+jwt; the kinds are not interchangeable", async () => {
    const claims = launchClaims({ a: "kavach" }, NOW);
    const plainJwt = await signLaunch(claims, { key: current.privateKey, kid: current.kid, header: { typ: "JWT" } });
    await expectCode(verifyLaunch(plainJwt, "kavach"), "PLATFORM_SSO_TOKEN_INVALID");
    const { token: dlg } = await mintDelegationToken({ username: "admin", postings: [], roles: [] }, "kavach", current.privateKey, current.kid, NOW);
    await expectCode(verifyLaunch(dlg, "kavach"), "PLATFORM_SSO_TOKEN_INVALID");
    const launch = await signLaunch(claims, { key: current.privateKey, kid: current.kid });
    await expectCode(verifyDelegationToken(launch, "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
  });
});
