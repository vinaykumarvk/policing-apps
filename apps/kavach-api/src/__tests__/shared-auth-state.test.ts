// PPB-002 (AM-PPB002): kavach-api rate-limit state shared across replicas through the kavach DB.
//   - two app instances (replicas: same rate-limit namespace) on ONE database: the global per-IP limiter counts
//     requests to A and B together; another deployment's namespace is separate;
//   - fail closed: a rate-limit store DB error refuses the request (503 AUTH_STATE_UNAVAILABLE), never allows;
//   - expiry: counter rows past their window are purged; windows reset; concurrent increments are never lost.
// ADR-006 P1-06 (D-P1-3): kavach-api keeps no session deny-list; callers carry platform access tokens, so every
// replica authenticates the same token without shared session state.
// Real kavach DB (TH-DB-READY): the apps and stores run as the runtime login kavach_api; grants are changed only by the
// owner (kavach_migrator) inside try/finally.
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPgRateLimitStore } from "@puda/api-core";
import { accessCookie, buildTestApp, GUNTUR, testDb } from "./helpers";

let owner: Pool;
let api: Pool;
let apps: FastifyInstance[] = [];
let cookie: string;

beforeAll(async () => {
  owner = new Pool({ connectionString: testDb().migratorUrl, max: 2 });
  api = new Pool({ connectionString: testDb().apiUrl, max: 4 });
  cookie = await accessCookie({ user_id: "sp_ppb002", roles: ["sp"], scopePaths: [GUNTUR] });
});
afterEach(async () => {
  for (const a of apps) await a.close();
  apps = [];
});
afterAll(async () => {
  await owner?.end();
  await api?.end();
});

/** Two replicas of one deployment: same rate-limit namespace, one database. */
async function replicas(): Promise<[FastifyInstance, FastifyInstance]> {
  const ns = randomUUID();
  const a = await buildTestApp(null, { rateLimitNamespace: ns });
  const b = await buildTestApp(null, { rateLimitNamespace: ns });
  apps.push(a, b);
  return [a, b];
}

const me = (app: FastifyInstance, remoteAddress: string) =>
  app.inject({ method: "GET", url: "/api/v1/auth/me", remoteAddress, headers: { cookie } });

describe("PPB-002 two instances sharing one database", () => {
  it("both replicas accept the same platform access token (no per-replica session state)", async () => {
    const [a, b] = await replicas();
    expect((await me(a, "192.0.2.10")).statusCode).toBe(200);
    expect((await me(b, "192.0.2.10")).statusCode).toBe(200);
  });

  it("the global limiter (one bucket per IP across routes) counts across A and B; another namespace is separate", async () => {
    const [a, b] = await replicas();
    const ip = `198.51.100.${1 + Math.floor(Math.random() * 200)}`;
    const max = Number.parseInt(process.env.RATE_LIMIT_MAX || "100", 10);
    for (let i = 0; i < max; i++) expect((await me(i % 2 === 0 ? a : b, ip)).statusCode, `GET ${i + 1}`).toBe(200);
    for (const app of [a, b]) {
      const r = await me(app, ip);
      expect(r.statusCode).toBe(429);
      expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    }

    // the global bucket is per IP across routes: a POST without its own limiter config from the same IP is refused too.
    // (Finding, unchanged by PPB-002: createApp's "30/min for mutations" onRoute hook runs after the plugin's own onRoute
    // hook, so the plugin never sees it and mutations fall under the global limit.)
    const r = await b.inject({ method: "POST", url: "/api/v1/alert-rules", remoteAddress: ip, headers: { cookie }, payload: {} });
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);

    // control: a separate namespace (another test app) has its own counters
    const other = await buildTestApp(null);
    apps.push(other);
    expect((await me(other, ip)).statusCode).toBe(200);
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
  it("rate-limit counters unwritable → 503 AUTH_STATE_UNAVAILABLE (the limiter never lets the request through)", async () => {
    const [a] = await replicas();
    await owner.query("REVOKE INSERT, UPDATE ON kavach.rate_limit_counter FROM kavach_api_runtime");
    try {
      const r = await me(a, "192.0.2.77");
      expect([r.statusCode, r.json().error]).toEqual([503, "AUTH_STATE_UNAVAILABLE"]);
    } finally {
      await owner.query("GRANT INSERT, UPDATE ON kavach.rate_limit_counter TO kavach_api_runtime");
    }
    expect((await me(a, "192.0.2.77")).statusCode).not.toBe(503);
  });
});

describe("PPB-002 expiry cleanup", () => {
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
