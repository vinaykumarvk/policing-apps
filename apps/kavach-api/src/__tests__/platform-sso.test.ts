// kavach-api platform SSO exchange (API-KAV-AUTH-001..003) — FR-015-tests TC-030a, TC-030b, TC-030c, TC-011 (kavach
// audience), TC-007/TC-008 (kavach replay), TC-006 (session shape); FR-008-tests TC-060 (kavach part, AT-FR008-05);
// TS-FR012-INT-02 (launch delivers the aud=kavach token, exchange sub mismatch, kavach refuses a delegation token on
// /api/v1/ai-outputs*). Real kavach DB as the runtime login kavach_api (TH-DB-READY); per-run Ed25519 keys.
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { decodeJwt, decodeProtectedHeader, SignJWT } from "jose";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildTestApp, exchange, GUNTUR, launchPair, platformKeys, posting, sessionCookie, testDb, type Platform } from "./helpers";

let platform: Platform;
let apps: FastifyInstance[] = [];
let owner: Pool;

async function freshApp(p: Platform | null = platform): Promise<FastifyInstance> {
  const app = await buildTestApp(p);
  apps.push(app);
  return app;
}

beforeAll(async () => {
  platform = await platformKeys();
  owner = new Pool({ connectionString: testDb().migratorUrl, max: 2 });
});
afterEach(async () => {
  for (const a of apps) await a.close();
  apps = [];
});
afterAll(async () => {
  await owner?.end();
});

describe("TC-030a / TC-060 exchange without data scope", () => {
  it("j = [] and an officer persona (t = ap-police) → 403 SCOPE_NOT_RESOLVED, no cookie, nonce not consumed", async () => {
    const app = await freshApp();
    const l = await launchPair(platform, { j: [], postings: [], p: "ap_officer", t: "ap-police" });
    const res = await exchange(app, { token: l.token, delegationToken: l.delegationToken });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("SCOPE_NOT_RESOLVED");
    expect(res.headers["set-cookie"]).toBeUndefined();
    const rows = await owner.query("SELECT 1 FROM kavach.audit_event WHERE request_id = $1", [l.claims.n]);
    expect(rows.rowCount).toBe(0);
  });

  it("j = [] and persona platform_admin → 200 session with scopePaths []", async () => {
    const app = await freshApp();
    const l = await launchPair(platform, { j: [], postings: [], p: "platform_admin", roles: ["platform_administrator"], u: "admin" });
    const res = await exchange(app, { token: l.token, delegationToken: l.delegationToken });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ username: "admin", roles: ["platform_administrator"], scopePaths: [] });
    const me = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie: sessionCookie(res) } });
    expect(me.statusCode).toBe(200);
    expect(me.json().scopePaths).toEqual([]);
  });
});

describe("TC-030b delegation token checks", () => {
  const cases: Array<[string, Parameters<typeof launchPair>[1], number, string]> = [
    ["other sub", { dlgSub: "someone_else" }, 401, "DELEGATION_SUBJECT_MISMATCH"],
    ["expired", { dlgTtl: 1, now: new Date(Date.now() - 50_000) }, 401, "DELEGATION_TOKEN_EXPIRED"],
    ["aud=dopams", { dlgAud: "dopams" }, 403, "DELEGATION_TOKEN_AUDIENCE"],
  ];
  for (const [label, input, status, code] of cases) {
    it(`${label} → ${status} ${code}`, async () => {
      const app = await freshApp();
      const l = await launchPair(platform, input);
      // the expired case mints both tokens 50 s ago: the launch token (60 s) is still valid, the 1 s dlg token is not
      const res = await exchange(app, { token: l.token, delegationToken: l.delegationToken });
      expect(res.statusCode).toBe(status);
      expect(res.json().error).toBe(code);
      expect(res.headers["set-cookie"]).toBeUndefined();
    });
  }

  it("a delegation token from an earlier launch (other posting) paired with a new launch token → 401 DELEGATION_TOKEN_INVALID (security review M-1)", async () => {
    const app = await freshApp();
    const old = await launchPair(platform, { u: "sp_moved", postings: [posting(GUNTUR)], roles: ["ap_officer", "sp"] });
    const fresh = await launchPair(platform, { u: "sp_moved", postings: [posting("ap.rng_eluru.dst_2812")], roles: ["ap_officer", "sp"] });
    const res = await exchange(app, { token: fresh.token, delegationToken: old.delegationToken });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("DELEGATION_TOKEN_INVALID");
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("HS256 delegation token (shared-secret forgery) → 401 DELEGATION_TOKEN_INVALID", async () => {
    const app = await freshApp();
    const l = await launchPair(platform);
    const hs = await new SignJWT({ jurisdiction: [GUNTUR], postings: [posting(GUNTUR)], roles: ["sp"] })
      .setProtectedHeader({ alg: "HS256", kid: platform.pair.kid, typ: "dlg+jwt" })
      .setIssuer("platform-api")
      .setSubject(l.claims.u)
      .setAudience("kavach")
      .setIssuedAt()
      .setExpirationTime("10m")
      .setJti("0123456789abcdef0123")
      .sign(randomBytes(32));
    const res = await exchange(app, { token: l.token, delegationToken: hs });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("DELEGATION_TOKEN_INVALID");
  });

  it("missing delegationToken or an extra property → 400 VALIDATION_ERROR", async () => {
    const app = await freshApp();
    const l = await launchPair(platform);
    const a = await exchange(app, { token: l.token });
    expect(a.statusCode).toBe(400);
    expect(a.json().error).toBe("VALIDATION_ERROR");
    const b = await exchange(app, { token: l.token, delegationToken: l.delegationToken, scopePaths: ["ap"] });
    expect(b.statusCode).toBe(400);
    expect(b.json().error).toBe("VALIDATION_ERROR");
  });
});

describe("TC-030c delegation token kept server-side", () => {
  it("never returned to the browser; one store entry for the session jti; logout removes it and revokes the session", async () => {
    const app = await freshApp();
    const l = await launchPair(platform);
    const res = await exchange(app, { token: l.token, delegationToken: l.delegationToken });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(l.delegationToken);
    expect(JSON.stringify(res.headers)).not.toContain(l.delegationToken);
    const cookie = sessionCookie(res);
    const sessionToken = cookie.slice("kavach_session=".length);
    const jti = decodeJwt(sessionToken).jti as string;
    expect(app.kavach.delegationStore.size()).toBe(1);
    expect(app.kavach.delegationStore.get(jti)?.token).toBe(l.delegationToken);

    const out = await app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { cookie } });
    expect(out.statusCode).toBe(200);
    expect(out.json()).toEqual({ ok: true });
    expect(String(out.headers["set-cookie"])).toMatch(/kavach_session=;/);
    expect(app.kavach.delegationStore.get(jti)).toBeNull();
    const me = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie } });
    expect(me.statusCode).toBe(401);
    expect(me.json().error).toBe("TOKEN_REVOKED");
    // idempotent
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/logout" })).json()).toEqual({ ok: true });
  });
});

describe("TC-006 (kavach) valid exchange and session shape", () => {
  it("200 {user} only (no token in the body); cookie kavach_session HttpOnly, SameSite=Strict, Max-Age 900; JWT iss = aud = kavach, exp − iat ≤ 900, carries j/postings", async () => {
    const app = await freshApp();
    const l = await launchPair(platform, { roles: ["ap_officer", "sp"] });
    const res = await exchange(app, { token: l.token, delegationToken: l.delegationToken });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user).toEqual({
      userId: l.claims.u,
      username: l.claims.u,
      displayName: l.claims.d,
      roles: ["ap_officer", "sp"],
      postings: l.claims.postings,
      scopePaths: [GUNTUR],
    });
    const setCookie = String(res.headers["set-cookie"]);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(setCookie).toMatch(/Max-Age=900/);
    expect(setCookie).toMatch(/Path=\/kavach\/;/); // never sent to platform-web, platform-api or /domains (review L-1)
    const jwt = sessionCookie(res).slice("kavach_session=".length);
    // requirement-driven change (contract amendment, review M-2): cookie-only — the body carries the user only
    expect(Object.keys(body)).toEqual(["user"]);
    expect(res.body).not.toContain(jwt);
    expect(decodeProtectedHeader(jwt).alg).toBe("HS256");
    const p = decodeJwt(jwt) as Record<string, unknown> & { iat: number; exp: number };
    expect(p.iss).toBe("kavach");
    expect(p.aud).toBe("kavach");
    expect(p.exp - p.iat).toBeLessThanOrEqual(900);
    expect(p.scopePaths).toEqual([GUNTUR]);
    expect(p.postings).toEqual(l.claims.postings);
    const me = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie: sessionCookie(res) } });
    expect(me.json()).toEqual(body.user);
    const bearer = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { authorization: `Bearer ${jwt}` } });
    expect(bearer.statusCode).toBe(200);
  });

  it("the exchange is recorded once in kavach.audit_event (actor, action, scope; no token material)", async () => {
    const app = await freshApp();
    const l = await launchPair(platform);
    expect((await exchange(app, { token: l.token, delegationToken: l.delegationToken })).statusCode).toBe(200);
    const rows = await owner.query(
      "SELECT actor_user_id, action, resource, scope_paths::text[] AS scope, outcome, detail FROM kavach.audit_event WHERE request_id = $1",
      [l.claims.n],
    );
    expect(rows.rows).toEqual([
      {
        actor_user_id: l.claims.u,
        action: "auth.platform_sso",
        resource: "POST /api/v1/auth/platform-sso",
        scope: [GUNTUR],
        outcome: "ALLOWED",
        detail: { event: "platform_sso", jti: l.claims.n, persona: "ap_officer" },
      },
    ]);
    expect(JSON.stringify(rows.rows)).not.toContain(l.delegationToken);
  });
});

describe("TC-007 / TC-008 (kavach) single-use launch token", () => {
  it("the same token twice → second 401 PLATFORM_SSO_TOKEN_REPLAYED, no cookie", async () => {
    const app = await freshApp();
    const l = await launchPair(platform);
    expect((await exchange(app, { token: l.token, delegationToken: l.delegationToken })).statusCode).toBe(200);
    const again = await exchange(app, { token: l.token, delegationToken: l.delegationToken });
    expect(again.statusCode).toBe(401);
    expect(again.json().error).toBe("PLATFORM_SSO_TOKEN_REPLAYED");
    expect(again.headers["set-cookie"]).toBeUndefined();
  });

  it("5 concurrent exchanges of one token (two api replicas) → exactly one 200, four 401 REPLAYED, one nonce row", async () => {
    const a = await freshApp();
    const b = await freshApp();
    const l = await launchPair(platform);
    const results = await Promise.all(
      [a, b, a, b, a].map((app) => exchange(app, { token: l.token, delegationToken: l.delegationToken })),
    );
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    const refused = results.filter((r) => r.statusCode === 401);
    expect(refused).toHaveLength(4);
    for (const r of refused) expect(r.json().error).toBe("PLATFORM_SSO_TOKEN_REPLAYED");
    const rows = await owner.query("SELECT 1 FROM kavach.audit_event WHERE request_id = $1", [l.claims.n]);
    expect(rows.rowCount).toBe(1);
  });
});

describe("single-use nonce under concurrency (sso-nonce.ts: advisory lock + existence check in one transaction)", () => {
  it("20 simultaneous consumes of one launch nonce on separate connections → exactly one true, one audit row", async () => {
    const { consumeLaunchNonce } = await import("../auth/sso-nonce");
    const pool = new Pool({ connectionString: testDb().apiUrl, max: 20 });
    try {
      const l = await launchPair(platform);
      const results = await Promise.all(Array.from({ length: 20 }, () => consumeLaunchNonce(pool, l.claims)));
      expect(results.filter(Boolean)).toHaveLength(1);
      const rows = await owner.query("SELECT 1 FROM kavach.audit_event WHERE request_id = $1", [l.claims.n]);
      expect(rows.rowCount).toBe(1);
      expect(await consumeLaunchNonce(pool, l.claims)).toBe(false);
    } finally {
      await pool.end();
    }
  });
});

describe("TC-011 (kavach audience) and verifier failures", () => {
  it("a dopams launch token at kavach-api → 401 PLATFORM_SSO_TOKEN_INVALID", async () => {
    const app = await freshApp();
    const l = await launchPair(platform, { a: "dopams" });
    const res = await exchange(app, { token: l.token, delegationToken: l.delegationToken });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("PLATFORM_SSO_TOKEN_INVALID");
  });

  it("a token signed by another platform key → 401 PLATFORM_SSO_TOKEN_INVALID", async () => {
    const app = await freshApp();
    const other = await platformKeys();
    const l = await launchPair(other);
    const res = await exchange(app, { token: l.token, delegationToken: l.delegationToken });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("PLATFORM_SSO_TOKEN_INVALID");
  });

  it("no JWKS configured → 503 PLATFORM_SSO_NOT_CONFIGURED", async () => {
    const app = await freshApp(null);
    const l = await launchPair(platform);
    const res = await exchange(app, { token: l.token, delegationToken: l.delegationToken });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("PLATFORM_SSO_NOT_CONFIGURED");
  });
});

describe("TS-FR012-INT-02 (kavach side) delegation tokens are not sessions", () => {
  it("an aud=kavach delegation token as Bearer on /api/v1/ai-outputs* → 403 DELEGATION_TOKEN_AUDIENCE", async () => {
    const app = await freshApp();
    const l = await launchPair(platform);
    for (const url of ["/api/v1/ai-outputs", "/api/v1/ai-outputs/some-id/signoffs"]) {
      const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${l.delegationToken}` } });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("DELEGATION_TOKEN_AUDIENCE");
    }
  });

  it("a delegation token is refused on every other protected route too (403); a launch token is no session (401 INVALID_TOKEN)", async () => {
    const app = await freshApp();
    const l = await launchPair(platform);
    const dlg = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { authorization: `Bearer ${l.delegationToken}` } });
    expect(dlg.statusCode).toBe(403);
    expect(dlg.json().error).toBe("DELEGATION_TOKEN_AUDIENCE");
    const launch = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { authorization: `Bearer ${l.token}` } });
    expect(launch.statusCode).toBe(401);
    expect(launch.json().error).toBe("INVALID_TOKEN");
  });

  it("a session minted with another service's secret (or for another app) → 401 INVALID_TOKEN", async () => {
    const app = await freshApp();
    const foreign = await new SignJWT({ userId: "u", userType: "OFFICER", roles: ["sp"] })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("dopams")
      .setAudience("dopams")
      .setIssuedAt()
      .setExpirationTime("10m")
      .setJti("x")
      .sign(randomBytes(32));
    const res = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie: `kavach_session=${foreign}` } });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("INVALID_TOKEN");
    const none = await app.inject({ method: "GET", url: "/api/v1/auth/me" });
    expect(none.statusCode).toBe(401);
    expect(none.json().error).toBe("AUTHENTICATION_REQUIRED");
  });
});
