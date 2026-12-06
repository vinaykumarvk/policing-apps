// PPB-002 (AM-PPB002): kavach-api auth state shared across replicas through the kavach DB.
//   - two app instances (replicas: same JWT_SECRET, same rate-limit namespace) on ONE database: a logout on A is
//     refused on B (401 TOKEN_REVOKED); the per-IP platform-sso limit counts requests to A and B together;
//   - fail closed: a deny-list or rate-limit store DB error refuses the request (503 AUTH_STATE_UNAVAILABLE), never allows;
//   - expiry: deny-list rows carry the session expiry and are purged once past it; counter rows past their window are
//     purged; windows reset; concurrent increments are never lost.
// Real kavach DB (TH-DB-READY): the apps and stores run as the runtime login kavach_api; grants are changed only by the
// owner (kavach_migrator) inside try/finally.
import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { decodeJwt } from "jose";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPgRateLimitStore, PLATFORM_SSO_RATE_LIMIT } from "@puda/api-core";
import { createPgRevocationStore } from "../auth/revocation-store";
import { buildTestApp, exchange, launchPair, platformKeys, sessionCookie, testDb, type Platform } from "./helpers";

let platform: Platform;
let owner: Pool;
let api: Pool;
let apps: FastifyInstance[] = [];

beforeAll(async () => {
  platform = await platformKeys();
  owner = new Pool({ connectionString: testDb().migratorUrl, max: 2 });
  api = new Pool({ connectionString: testDb().apiUrl, max: 4 });
});
afterEach(async () => {
  for (const a of apps) await a.close();
  apps = [];
});
afterAll(async () => {
  await owner?.end();
  await api?.end();
});

/** Two replicas of one deployment: same session secret, same rate-limit namespace, one database. */
async function replicas(): Promise<[FastifyInstance, FastifyInstance]> {
  const secret = randomBytes(32);
  const ns = randomUUID();
  const a = await buildTestApp(platform, { secret, rateLimitNamespace: ns });
  const b = await buildTestApp(platform, { secret, rateLimitNamespace: ns });
  apps.push(a, b);
  return [a, b];
}

const me = (app: FastifyInstance, cookie: string) => app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie } });
const sso = (app: FastifyInstance, remoteAddress: string) =>
  app.inject({ method: "POST", url: "/api/v1/auth/platform-sso", remoteAddress, payload: {} });

describe("PPB-002 two instances sharing one database", () => {
  it("a logout on instance A is refused on instance B (401 TOKEN_REVOKED); the row carries the session expiry", async () => {
    const [a, b] = await replicas();
    const l = await launchPair(platform);
    const res = await exchange(a, { token: l.token, delegationToken: l.delegationToken });
    expect(res.statusCode).toBe(200);
    const cookie = sessionCookie(res);
    expect((await me(b, cookie)).statusCode).toBe(200); // B accepts A's session (shared secret)

    const out = await a.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { cookie } });
    expect(out.json()).toEqual({ ok: true });

    const onB = await me(b, cookie);
    expect([onB.statusCode, onB.json().error]).toEqual([401, "TOKEN_REVOKED"]);
    const onA = await me(a, cookie);
    expect([onA.statusCode, onA.json().error]).toEqual([401, "TOKEN_REVOKED"]);

    const claims = decodeJwt(cookie.split("=")[1]);
    const row = await owner.query(
      "SELECT (extract(epoch FROM expires_at) * 1000)::bigint AS exp_ms FROM kavach.session_revocation WHERE jti = $1",
      [claims.jti],
    );
    expect(row.rows.map((r) => Number(r.exp_ms))).toEqual([Number(claims.exp) * 1000]);
  });

  it("the per-IP platform-sso limit counts requests to A and B together; another deployment's namespace is separate", async () => {
    const [a, b] = await replicas();
    const ip = `203.0.113.${1 + Math.floor(Math.random() * 200)}`;
    const max = PLATFORM_SSO_RATE_LIMIT.max;
    for (let i = 0; i < max; i++) {
      const r = await sso(i % 2 === 0 ? a : b, ip);
      expect(r.statusCode, `request ${i + 1}`).not.toBe(429);
    }
    for (const app of [a, b]) {
      const r = await sso(app, ip);
      expect([r.statusCode, r.json().error]).toEqual([429, "RATE_LIMITED"]);
      expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    }
    // control: a separate namespace (another test app) has its own counters
    const other = await buildTestApp(platform);
    apps.push(other);
    expect((await sso(other, ip)).statusCode).not.toBe(429);
  });

  it("the global limiter (one bucket per IP across routes) counts across A and B", async () => {
    const [a, b] = await replicas();
    const ip = `198.51.100.${1 + Math.floor(Math.random() * 200)}`;
    const l = await launchPair(platform);
    const cookie = sessionCookie(await exchange(a, { token: l.token, delegationToken: l.delegationToken }));
    const max = Number.parseInt(process.env.RATE_LIMIT_MAX || "100", 10);
    const get = (app: FastifyInstance) => app.inject({ method: "GET", url: "/api/v1/auth/me", remoteAddress: ip, headers: { cookie } });
    for (let i = 0; i < max; i++) expect((await get(i % 2 === 0 ? a : b)).statusCode, `GET ${i + 1}`).toBe(200);
    for (const app of [a, b]) expect([(await get(app)).statusCode]).toEqual([429]);

    // the global bucket is per IP across routes: a POST without its own limiter config from the same IP is refused too.
    // (Finding, unchanged by PPB-002: createApp's "30/min for mutations" onRoute hook runs after the plugin's own onRoute
    // hook, so the plugin never sees it and mutations fall under the global limit.)
    const r = await b.inject({ method: "POST", url: "/api/v1/auth/logout", remoteAddress: ip });
    expect([r.statusCode, r.json().error]).toEqual([429, "RATE_LIMITED"]);
  });

  it("/health and /ready keep an in-process limiter: they answer while the shared counters are unavailable", async () => {
    const [a] = await replicas();
    await owner.query("REVOKE INSERT, UPDATE ON kavach.rate_limit_counter FROM kavach_api_runtime");
    try {
      expect((await a.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
      // /ready answers its own composition (this test app has no gateway/object store, so it may be 503 "down") — but
      // never the limiter's AUTH_STATE_UNAVAILABLE
      const ready = await a.inject({ method: "GET", url: "/ready" });
      expect(ready.json().error).not.toBe("AUTH_STATE_UNAVAILABLE");
      expect(ready.json()).toHaveProperty("checks");
    } finally {
      await owner.query("GRANT INSERT, UPDATE ON kavach.rate_limit_counter TO kavach_api_runtime");
    }
  });
});

describe("PPB-002 fail closed on a database error", () => {
  it("deny-list unreadable → 503 AUTH_STATE_UNAVAILABLE on an authenticated request (never allowed)", async () => {
    const [a] = await replicas();
    const l = await launchPair(platform);
    const cookie = sessionCookie(await exchange(a, { token: l.token, delegationToken: l.delegationToken }));
    expect((await me(a, cookie)).statusCode).toBe(200);
    await owner.query("REVOKE SELECT ON kavach.session_revocation FROM kavach_api_runtime");
    try {
      const r = await me(a, cookie);
      expect([r.statusCode, r.json().error, r.headers["retry-after"]]).toEqual([503, "AUTH_STATE_UNAVAILABLE", "5"]);
    } finally {
      await owner.query("GRANT SELECT ON kavach.session_revocation TO kavach_api_runtime");
    }
    expect((await me(a, cookie)).statusCode).toBe(200);
  });

  it("deny-list unwritable → logout answers 503 AUTH_STATE_UNAVAILABLE (not acknowledged) and still clears the cookie", async () => {
    const [a] = await replicas();
    const l = await launchPair(platform);
    const cookie = sessionCookie(await exchange(a, { token: l.token, delegationToken: l.delegationToken }));
    await owner.query("REVOKE INSERT ON kavach.session_revocation FROM kavach_api_runtime");
    try {
      const r = await a.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { cookie } });
      expect([r.statusCode, r.json().error]).toEqual([503, "AUTH_STATE_UNAVAILABLE"]);
      expect(String(r.headers["set-cookie"])).toMatch(/kavach_session=;/);
    } finally {
      await owner.query("GRANT INSERT ON kavach.session_revocation TO kavach_api_runtime");
    }
  });

  it("rate-limit counters unwritable → 503 AUTH_STATE_UNAVAILABLE (the limiter never lets the request through)", async () => {
    const [a] = await replicas();
    await owner.query("REVOKE INSERT, UPDATE ON kavach.rate_limit_counter FROM kavach_api_runtime");
    try {
      const r = await sso(a, "192.0.2.77");
      expect([r.statusCode, r.json().error]).toEqual([503, "AUTH_STATE_UNAVAILABLE"]);
    } finally {
      await owner.query("GRANT INSERT, UPDATE ON kavach.rate_limit_counter TO kavach_api_runtime");
    }
    expect((await sso(a, "192.0.2.77")).statusCode).not.toBe(503);
  });

  it("revocation store: a query error raises AuthStateUnavailableError from isRevoked and revoke", async () => {
    const store = createPgRevocationStore(() => Promise.reject(new Error("connection refused")));
    await expect(store.isRevoked("x")).rejects.toMatchObject({ statusCode: 503, code: "AUTH_STATE_UNAVAILABLE" });
    await expect(store.revoke("x", Date.now() + 60_000)).rejects.toMatchObject({ statusCode: 503, code: "AUTH_STATE_UNAVAILABLE" });
  });
});

describe("PPB-002 expiry cleanup", () => {
  it("deny-list: an entry stops applying at the session expiry and is purged (opportunistically and on demand)", async () => {
    let t = Date.now();
    const store = createPgRevocationStore((text, params) => api.query(text, params), { now: () => t, cleanupIntervalMs: 0 });
    const tag = `ppb002-${randomUUID()}`;
    await store.revoke(`${tag}-short`, t + 1_000);
    await store.revoke(`${tag}-long`, t + 900_000);
    await store.revoke(`${tag}-past`, t - 1); // already expired: not stored
    expect(await store.isRevoked(`${tag}-short`)).toBe(true);
    const count = async () =>
      (await owner.query("SELECT jti FROM kavach.session_revocation WHERE jti LIKE $1 ORDER BY jti", [`${tag}%`])).rows.map((r) => r.jti);
    expect(await count()).toEqual([`${tag}-long`, `${tag}-short`]);

    t += 2_000; // past the short session's expiry
    expect(await store.isRevoked(`${tag}-short`)).toBe(false); // the token is expired anyway; the row no longer applies
    await new Promise((r) => setTimeout(r, 200)); // the opportunistic purge is fire-and-forget
    expect(await count()).toEqual([`${tag}-long`]);

    t += 900_000;
    expect(await store.purgeExpired()).toBeGreaterThanOrEqual(1);
    expect(await count()).toEqual([]);
  });

  it("rate-limit counters: a window resets after it ends, expired rows are purged, concurrent increments are never lost", async () => {
    const Store = createPgRateLimitStore({ query: (text, params) => api.query(text, params), table: "kavach.rate_limit_counter", namespace: `ppb002-${randomUUID()}`, cleanupIntervalMs: 0 });
    const store = new Store({}) as unknown as { incr(k: string, cb: (e: Error | null, r: { current: number; ttl: number } | null) => void, w: number, m: number): void };
    const incr = (key: string, windowMs: number) =>
      new Promise<{ current: number; ttl: number }>((res, rej) => store.incr(key, (e, r) => (e ? rej(e) : res(r!)), windowMs, 10));

    // atomic across concurrent callers (two pools = two "replicas" would behave the same; one pool, parallel connections)
    const results = await Promise.all(Array.from({ length: 40 }, () => incr("burst", 60_000)));
    expect(results.map((r) => r.current).sort((x, y) => x - y)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(results.every((r) => r.ttl > 0 && r.ttl <= 60_000)).toBe(true);

    expect((await incr("short", 300)).current).toBe(1);
    expect((await incr("short", 300)).current).toBe(2);
    await new Promise((r) => setTimeout(r, 400));
    expect((await incr("short", 300)).current).toBe(1); // new window

    await incr("gone", 100);
    await new Promise((r) => setTimeout(r, 300));
    await incr("trigger", 60_000); // cleanupIntervalMs 0: this increment fires the purge
    await new Promise((r) => setTimeout(r, 200));
    const left = await owner.query("SELECT count(*)::int AS n FROM kavach.rate_limit_counter WHERE reset_at < clock_timestamp()");
    expect(left.rows[0].n).toBe(0);
  });
});
