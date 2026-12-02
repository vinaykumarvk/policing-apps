/**
 * TS-FR003-INT-01 — FR-003-tests TC-031..TC-033, TC-035, TC-036 (+ TC-037 unknown route; AT-FR003-07; AC-003-3).
 * Faults are configured through the same env variables the service reads (no code change); now/rand are injected.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../server";
import { createPool } from "../db";
import { CLIENT_SECRETS, DbUrls, FORM, basicAuth, freshDb, testConfig, testServer, tokenFor } from "./helpers";

let db: DbUrls;
let token = "";
const apps: Awaited<ReturnType<typeof testServer>>[] = [];
const mk = async (env: Record<string, string>, extra: Record<string, unknown> = {}) => {
  const a = await testServer(db.api, { env, ...extra });
  apps.push(a);
  return a;
};

beforeAll(async () => {
  db = await freshDb("faults", { load1k: true });
  token = await tokenFor(await mk({}), "kavach-connector");
});
afterAll(async () => {
  for (const a of apps) await a.close();
});

describe("fault injection (AC-003-3)", () => {
  it("TC-031 outage window covering now: every /cctns/v1/* incl. token -> 503 CCTNS_UNAVAILABLE + Retry-After to window end; /health and /ready 200; after the window calls succeed", async () => {
    const now = new Date("2026-12-05T10:02:00Z");
    let clock = now;
    const app = await mk({ CCTNS_SIM_OUTAGE_WINDOWS: "2026-12-05T10:00:00Z/2026-12-05T10:05:00Z" }, { now: () => clock });
    for (const [method, url] of [
      ["GET", "/cctns/v1/firs"],
      ["GET", "/cctns/v1/persons"],
      ["GET", "/cctns/v1/changes?after=0"],
      ["GET", "/cctns/v1/firs/1"],
      ["POST", "/cctns/v1/oauth/token"],
    ] as const) {
      const r = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, ...FORM }, payload: method === "POST" ? "grant_type=client_credentials" : undefined });
      expect(r.statusCode, url).toBe(503);
      expect(r.json().error).toBe("CCTNS_UNAVAILABLE");
      expect(r.headers["retry-after"]).toBe("180");
    }
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/ready" })).json()).toEqual({ status: "ok", checks: { db: "up" } });
    clock = new Date("2026-12-05T10:05:01Z");
    expect((await app.inject({ method: "GET", url: "/cctns/v1/firs", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200);
  });

  it("TC-032 CCTNS_SIM_ERROR_RATE=1: data routes 500 INTERNAL_ERROR, token route 200; 0.5 gives roughly half (AT-FR003-07)", async () => {
    const app = await mk({ CCTNS_SIM_ERROR_RATE: "1" });
    for (const url of ["/cctns/v1/firs", "/cctns/v1/persons", "/cctns/v1/changes?after=0"]) {
      const r = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
      expect(r.statusCode).toBe(500);
      expect(r.json().error).toBe("INTERNAL_ERROR");
    }
    const t = await app.inject({ method: "POST", url: "/cctns/v1/oauth/token", headers: { ...FORM, authorization: basicAuth("kavach-connector", CLIENT_SECRETS["kavach-connector"]) }, payload: "grant_type=client_credentials" });
    expect(t.statusCode).toBe(200);
    let i = 0;
    const seq = () => [0.1, 0.9][i++ % 2];
    const half = await mk({ CCTNS_SIM_ERROR_RATE: "0.5" }, { rand: seq });
    let fails = 0;
    for (let k = 0; k < 200; k++) if ((await half.inject({ method: "GET", url: "/cctns/v1/firs?page_size=1", headers: { authorization: `Bearer ${token}` } })).statusCode === 500) fails++;
    expect(fails / 200).toBeGreaterThanOrEqual(0.35);
    expect(fails / 200).toBeLessThanOrEqual(0.65);
  });

  it("TC-033 CCTNS_SIM_LATENCY_MS=150,0 -> >= 150 ms; 150,50 with rand()=1 -> >= 200 ms", async () => {
    const a = await mk({ CCTNS_SIM_LATENCY_MS: "150,0" });
    let t = Date.now();
    await a.inject({ method: "GET", url: "/cctns/v1/firs?page_size=1", headers: { authorization: `Bearer ${token}` } });
    expect(Date.now() - t).toBeGreaterThanOrEqual(150);
    const b = await mk({ CCTNS_SIM_LATENCY_MS: "150,50" }, { rand: () => 1 });
    t = Date.now();
    const r = await b.inject({ method: "GET", url: "/cctns/v1/firs?page_size=1", headers: { authorization: `Bearer ${token}` } });
    expect(Date.now() - t).toBeGreaterThanOrEqual(200);
    expect(r.statusCode).toBe(200);
    const h = Date.now();
    await b.inject({ method: "GET", url: "/health" });
    expect(Date.now() - h).toBeLessThan(150);
  });

  it("TC-035 rate limit (lowered to 5 via buildServer option) -> 429 RATE_LIMITED with Retry-After", async () => {
    const app = await mk({}, { rateLimitMax: 5 });
    const codes: number[] = [];
    let last;
    for (let k = 0; k < 7; k++) {
      last = await app.inject({ method: "GET", url: "/cctns/v1/firs?page_size=1", headers: { authorization: `Bearer ${token}` } });
      codes.push(last.statusCode);
    }
    expect(codes.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(codes[6]).toBe(429);
    expect(last!.json().error).toBe("RATE_LIMITED");
    expect(Number(last!.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("TC-036 DB down (pool on a closed port): data routes 503 CCTNS_UNAVAILABLE Retry-After 5; /ready 503 down", async () => {
    const cfg = await testConfig("postgres://nobody:x@127.0.0.1:1/none");
    const pool = createPool(cfg.databaseUrl, { max: 2, connectionTimeoutMillis: 500 });
    const app = await buildServer({ config: cfg, pool, logger: false, activeCacheTtlMs: 0 });
    apps.push(app);
    for (const url of ["/cctns/v1/firs", "/cctns/v1/changes?after=0"]) {
      const r = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
      expect(r.statusCode, url).toBe(503);
      expect(r.json().error).toBe("CCTNS_UNAVAILABLE");
      expect(r.headers["retry-after"]).toBe("5");
    }
    const ready = await app.inject({ method: "GET", url: "/ready" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({ status: "down", checks: { db: "down" } });
    await pool.end().catch(() => undefined);
  });

  it("TC-037 unknown route -> 404 NOT_FOUND", async () => {
    const app = await mk({});
    const r = await app.inject({ method: "GET", url: "/cctns/v1/nope" });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toMatchObject({ error: "NOT_FOUND", statusCode: 404 });
  });
});
