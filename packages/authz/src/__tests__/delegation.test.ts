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
  verifyDelegationToken,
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

// ADR-006 P1-07 retired the launch token: mintLaunchToken and the "launch" kind of verifyPlatformToken are gone. The
// verifier properties those cases proved (TC-013..TC-016, TC-019, TC-020, no token in errors) are asserted here on
// the remaining delegation kind; a retired launch+jwt is refused like any other foreign token type.
describe("verifyPlatformToken (shared verifier properties, delegation kind)", () => {
  const subject = { username: "admin", postings: [], roles: [] };
  const dlg = (key = current.privateKey, kid = current.kid) => mintDelegationToken(subject, "kavach", key, kid, NOW).then((m) => m.token);

  it("the retired launch kind and launch API are gone from the package", async () => {
    const authz = await import("../index");
    expect("mintLaunchToken" in authz).toBe(false);
    expect("LAUNCH_TOKEN_TYP" in authz).toBe(false);
  });

  it("a launch+jwt signed by the platform key is refused (DELEGATION_TOKEN_INVALID)", async () => {
    const launch = await signLaunch(launchClaims({ a: "kavach" }, NOW), { key: current.privateKey, kid: current.kid });
    await expectCode(verifyDelegationToken(launch, "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
  });

  it("TC-013 the legacy shared-secret format → DELEGATION_TOKEN_INVALID", async () => {
    await expectCode(verifyDelegationToken(legacyHmacShapedToken({ sub: "admin", aud: "kavach" }), "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
  });

  it("TC-014 unknown kid → DELEGATION_TOKEN_INVALID", async () => {
    await expectCode(verifyDelegationToken(await dlg(current.privateKey, "unknown-kid"), "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
  });

  it("TC-016 rotation: previous kid accepted while published, refused after removal", async () => {
    const token = await dlg(other.privateKey, other.kid);
    const withPrevious = createJwksResolver({ publicKeysJson: publicKeysJson(current, other) })!;
    await expect(verifyDelegationToken(token, "kavach", withPrevious, NOW)).resolves.toMatchObject({ username: "admin" });
    await expectCode(verifyDelegationToken(token, "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
  });

  it("TC-020 truncated token and garbage → DELEGATION_TOKEN_INVALID (never a crash)", async () => {
    const token = await dlg();
    await expectCode(verifyDelegationToken(token.slice(0, 40), "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
    await expectCode(verifyDelegationToken(token.slice(0, Math.floor(token.length / 2)), "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
    await expectCode(verifyDelegationToken(tamperPayload(token), "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
    await expectCode(verifyDelegationToken("x".repeat(20), "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
    await expectCode(verifyDelegationToken("", "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
  });

  it("wrong issuer → DELEGATION_TOKEN_INVALID", async () => {
    const forged = await signLaunch(launchClaims({ a: "kavach" }, NOW), {
      key: current.privateKey,
      kid: current.kid,
      iss: "someone-else",
      header: { typ: "dlg+jwt" },
    });
    await expectCode(verifyDelegationToken(forged, "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
  });

  it("TC-019 JWKS URL unreachable with no cached key → PLATFORM_SSO_NOT_CONFIGURED", async () => {
    const port = await closedPort();
    const remote = createJwksResolver({ jwksUrl: `http://127.0.0.1:${port}/api/v1/platform/.well-known/jwks.json` })!;
    await expectCode(verifyDelegationToken(await dlg(), "kavach", remote, NOW), "PLATFORM_SSO_NOT_CONFIGURED");
  });

  it("errors never contain the token", async () => {
    const token = await dlg();
    const err = await verifyDelegationToken(token, "dopams", jwks, NOW).catch((e: unknown) => e as Error);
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

  it("L-6 maxTokenAge: a delegation token issued more than 930 s ago is refused", async () => {
    const { token } = await mintDelegationToken({ username: "u1", postings: [], roles: [] }, "kavach", current.privateKey, current.kid, new Date(NOW.getTime() - 935_000), 900);
    // exp = iat + 900 → expired beyond the 30 s skew as well; either way refused as expired.
    await expectCode(verifyDelegationToken(token, "kavach", jwks, NOW), "DELEGATION_TOKEN_EXPIRED");
  });

  it("L-7 typ: delegation tokens need typ dlg+jwt; a plain JWT or a launch+jwt is refused", async () => {
    const claims = launchClaims({ a: "kavach" }, NOW);
    const plainJwt = await signLaunch(claims, { key: current.privateKey, kid: current.kid, header: { typ: "JWT" } });
    await expectCode(verifyDelegationToken(plainJwt, "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
    const launch = await signLaunch(claims, { key: current.privateKey, kid: current.kid });
    await expectCode(verifyDelegationToken(launch, "kavach", jwks, NOW), "DELEGATION_TOKEN_INVALID");
  });
});
