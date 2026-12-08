// kavach-api accepts only platform access tokens (ADR-006 P1-06; D-P1-1, D-P1-3, D-P1-4) and keeps TS-FR012-INT-02:
// a delegation token (dlg+jwt) is refused with 403 DELEGATION_TOKEN_AUDIENCE, on /api/v1/ai-outputs* and every other
// protected route. Generated tests of the phase: valid token 200; each refusal code; an old app-session token 401; a
// launch token 401. Real kavach DB as the runtime login kavach_api (TH-DB-READY); every key is generated at run time.
import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintAccessToken } from "@policing-platform/authz";
import { mintTestAccessToken } from "@puda/api-core";
import { buildKavachApp } from "../app";
import { accessCookie, accessToken, buildTestApp, GUNTUR, launchPair, platformKeys, posting, testConfig, type Platform } from "./helpers";

let platform: Platform;
let app: FastifyInstance;

beforeAll(async () => {
  platform = await platformKeys();
  app = await buildTestApp(platform);
});
afterAll(async () => {
  await app?.close();
});

const me = (headers: Record<string, string> = {}) => app.inject({ method: "GET", url: "/api/v1/auth/me", headers });
const SP = { user_id: "sp_guntur", roles: ["ap_officer", "sp"], scopePaths: [GUNTUR], postings: [posting(GUNTUR)] };

/** A correctly shaped at+jwt for `aud`, signed by a key kavach-api does not trust. */
async function foreignAccessToken(aud: string) {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const kid = `foreign-${randomUUID().slice(0, 8)}`;
  const pub = await exportJWK(publicKey);
  const signingKey = { key: privateKey as CryptoKey, kid, publicJwk: { kty: "OKP", crv: "Ed25519", x: pub.x, kid, alg: "EdDSA", use: "sig" } };
  return (await mintAccessToken(signingKey as never, {
    aud: aud as never, sub: "u", preferred_username: "u", roles: ["sp"], scope: { tenant: "ap-police", nodes: [GUNTUR] },
    postings: [], sid: randomUUID(), auth_time: Math.floor(Date.now() / 1000) - 60,
  }, new Date())).token;
}

describe("platform access token (D-P1-1)", () => {
  it("valid at+jwt for aud kavach → 200 as Bearer and as cookie pp_at_kavach; identity, roles and scope come from the token", async () => {
    const token = await accessToken(SP);
    for (const headers of [{ authorization: `Bearer ${token}` }, { cookie: `pp_at_kavach=${token}` }]) {
      const res = await me(headers);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ userId: "sp_guntur", username: "sp_guntur", roles: ["ap_officer", "sp"], postings: [posting(GUNTUR)], scopePaths: [GUNTUR] });
    }
  });

  it("no credential → 401 TOKEN_MISSING (WWW-Authenticate Bearer)", async () => {
    const res = await me();
    expect([res.statusCode, res.json().error?.code]).toEqual([401, "TOKEN_MISSING"]);
    expect(res.headers["www-authenticate"]).toBe("Bearer");
  });

  it("each refusal code: TOKEN_EXPIRED, TOKEN_INVALID (garbage, other key), TOKEN_AUDIENCE, TOKEN_TYPE", async () => {
    const expired = await accessToken(SP, new Date(Date.now() - 3_600_000));
    const otherKey = await foreignAccessToken("kavach");
    const pair = await platformKeys();
    // the key the app trusts, but minted for dopams
    const dopams = await mintTestAccessToken({ audience: "dopams", sub: "u", username: "u", roles: ["sp"], nodes: [GUNTUR] });
    const cases: Array<[string, string, string]> = [
      ["expired", expired, "TOKEN_EXPIRED"],
      ["garbage", "not.a.jwt", "TOKEN_INVALID"],
      ["signed by another key", otherKey, "TOKEN_INVALID"],
      ["aud dopams", dopams, "TOKEN_AUDIENCE"],
    ];
    for (const [label, token, code] of cases) {
      const res = await me({ authorization: `Bearer ${token}` });
      expect([res.statusCode, res.json().error?.code], label).toEqual([401, code]);
    }
    // a correctly signed platform token whose typ is not at+jwt (a launch token) → TOKEN_TYPE
    const l = await launchPair(pair);
    const typApp = await buildKavachApp(testConfig(), { logger: false, rateLimitNamespace: randomBytes(8).toString("hex"), jwks: pair.jwks });
    try {
      const res = await typApp.inject({ method: "GET", url: "/api/v1/auth/me", headers: { authorization: `Bearer ${l.token}` } });
      expect([res.statusCode, res.json().error?.code]).toEqual([401, "TOKEN_TYPE"]);
    } finally {
      await typApp.close();
    }
  });

  it("an old kavach app-session token (HS256, iss = aud = kavach) → 401, as cookie or Bearer", async () => {
    const old = await new SignJWT({ userId: "u", userType: "PLATFORM_USER", roles: ["sp"], scopePaths: [GUNTUR] })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer("kavach").setAudience("kavach").setIssuedAt().setExpirationTime("10m").setJti("x")
      .sign(randomBytes(32));
    for (const headers of [{ cookie: `kavach_session=${old}` }, { cookie: `pp_at_kavach=${old}` }, { authorization: `Bearer ${old}` }]) {
      const res = await me(headers);
      expect(res.statusCode, JSON.stringify(headers).slice(0, 20)).toBe(401);
    }
    // the retired cookie name is never read, even next to nothing else
    expect((await me({ cookie: `kavach_session=${old}` })).json().error?.code).toBe("TOKEN_MISSING");
  });

  it("a launch token (launch+jwt) is no credential → 401", async () => {
    const l = await launchPair(platform);
    const res = await me({ authorization: `Bearer ${l.token}` });
    expect(res.statusCode).toBe(401);
  });

  it("the cookie of another audience is never read (pp_at_dopams) → 401 TOKEN_MISSING", async () => {
    const dopams = await mintTestAccessToken({ audience: "dopams", sub: "u", username: "u", roles: ["sp"], nodes: [GUNTUR] });
    const res = await me({ cookie: `pp_at_dopams=${dopams}` });
    expect([res.statusCode, res.json().error?.code]).toEqual([401, "TOKEN_MISSING"]);
  });

  it("removed routes: the launch exchange and the kavach logout no longer exist (404)", async () => {
    const cookie = await accessCookie(SP);
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { cookie } })).statusCode).toBe(404);
    const sso = ["/api/v1/auth", "platform-sso"].join("/");
    expect((await app.inject({ method: "POST", url: sso, headers: { cookie }, payload: {} })).statusCode).toBe(404);
  });

  it("no JWKS (development/test) → every token refused, never accepted", async () => {
    const noKeys = await buildKavachApp(testConfig(), { logger: false, rateLimitNamespace: randomBytes(8).toString("hex"), jwks: null });
    try {
      const res = await noKeys.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie: await accessCookie(SP) } });
      expect(res.statusCode).toBe(401);
    } finally {
      await noKeys.close();
    }
  });

  it("production without a platform JWKS refuses to build the app", async () => {
    await expect(
      buildKavachApp(testConfig({ nodeEnv: "production" }), { logger: false, rateLimitNamespace: randomBytes(8).toString("hex"), jwks: null }),
    ).rejects.toThrow(/JWKS missing/);
  });
});

describe("TS-FR012-INT-02 (kavach side) delegation tokens are not sessions", () => {
  it("an aud=kavach delegation token as Bearer on /api/v1/ai-outputs* → 403 DELEGATION_TOKEN_AUDIENCE", async () => {
    const l = await launchPair(platform);
    for (const url of ["/api/v1/ai-outputs", "/api/v1/ai-outputs/some-id/signoffs"]) {
      const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${l.delegationToken}` } });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("DELEGATION_TOKEN_AUDIENCE");
    }
  });

  it("a delegation token is refused on every other protected route too (403), also as the pp_at_kavach cookie", async () => {
    const l = await launchPair(platform);
    const dlg = await me({ authorization: `Bearer ${l.delegationToken}` });
    expect(dlg.statusCode).toBe(403);
    expect(dlg.json().error).toBe("DELEGATION_TOKEN_AUDIENCE");
    const asCookie = await me({ cookie: `pp_at_kavach=${l.delegationToken}` });
    expect([asCookie.statusCode, asCookie.json().error]).toEqual([403, "DELEGATION_TOKEN_AUDIENCE"]);
    const other = await launchPair(platform, { dlgAud: "dopams" });
    const res = await app.inject({ method: "GET", url: "/api/v1/ai-outputs", headers: { authorization: `Bearer ${other.delegationToken}` } });
    expect([res.statusCode, res.json().error]).toEqual([403, "DELEGATION_TOKEN_AUDIENCE"]);
  });
});
