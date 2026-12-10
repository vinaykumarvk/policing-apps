// ADR-006 D-P3-3: registerHealthRoutes — liveness, DB readiness, readiness composition, PPB-002 in-process probe limiter;
// createApp serves its probes through it.
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { describe, expect, it } from "vitest";
import { createApp } from "../app-builder";
import { registerHealthRoutes, type HealthRouteOptions } from "../routes/health-routes";
import { createPgRateLimitStore } from "../security/pg-rate-limit-store";

async function probeApp(opts?: HealthRouteOptions) {
  const app = Fastify({ logger: false });
  registerHealthRoutes(app, opts);
  await app.ready();
  return app;
}

describe("registerHealthRoutes", () => {
  it("GET /health → 200 {status:ok} and never calls the database", async () => {
    let calls = 0;
    const app = await probeApp({ dbQuery: async () => { calls += 1; throw new Error("down"); } });
    const r = await app.inject({ method: "GET", url: "/health" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ status: "ok" });
    expect(calls).toBe(0);
    await app.close();
  });

  it("GET /ready → 200 {status:ok} when the DB answers", async () => {
    const app = await probeApp({ dbQuery: async () => ({ rows: [] }) });
    const r = await app.inject({ method: "GET", url: "/ready" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ status: "ok" });
    await app.close();
  });

  it("GET /ready → 503 {status:degraded, reason:database_unreachable} when the DB is down", async () => {
    const app = await probeApp({ dbQuery: async () => { throw new Error("ECONNREFUSED"); } });
    const r = await app.inject({ method: "GET", url: "/ready" });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ status: "degraded", reason: "database_unreachable" });
    await app.close();
  });

  it("readiness composition replaces the DB check and passes its status and body through", async () => {
    let dbCalls = 0;
    const app = await probeApp({
      dbQuery: async () => { dbCalls += 1; },
      readiness: async () => ({ httpStatus: 503, body: { status: "down", components: { kafka: "down" } } }),
    });
    const r = await app.inject({ method: "GET", url: "/ready" });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ status: "down", components: { kafka: "down" } });
    expect(dbCalls).toBe(0);
    await app.close();
  });

  it("a throwing readiness composition → 503 {status:down, reason:readiness_check_failed}", async () => {
    const app = await probeApp({ readiness: async () => { throw new Error("boom"); } });
    const r = await app.inject({ method: "GET", url: "/ready" });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ status: "down", reason: "readiness_check_failed" });
    await app.close();
  });

  it("PPB-002: probes stay on an in-process limiter — a failing shared store never 503s them", async () => {
    const app = Fastify({ logger: false });
    await app.register(rateLimit, {
      max: 100,
      timeWindow: "1 minute",
      store: createPgRateLimitStore({ query: async () => { throw new Error("db down"); }, table: "rl" }) as never,
    });
    registerHealthRoutes(app, { dbQuery: async () => undefined });
    app.get("/other", async () => ({ ok: true }));
    await app.ready();
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/ready" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/other" })).statusCode).not.toBe(200);
    await app.close();
  });
});

describe("createApp probes come from registerHealthRoutes", () => {
  const base = {
    apiTitle: "t",
    apiDescription: "t",
    authMiddleware: { register: () => {} } as any,
    auditLogger: { register: () => {} } as any,
    logWarnFn: () => {},
    compression: false,
    swaggerUi: false,
    domainRoutes: async () => {},
  };

  it("/health 200, /ready 503 degraded when dbQueryFn fails", async () => {
    const app = await createApp({ ...base, dbQueryFn: async () => { throw new Error("down"); } }, false);
    expect((await app.inject({ method: "GET", url: "/health" })).json()).toEqual({ status: "ok" });
    const r = await app.inject({ method: "GET", url: "/ready" });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ status: "degraded", reason: "database_unreachable" });
    await app.close();
  });

  it("/ready uses the readiness composition when given", async () => {
    const app = await createApp(
      { ...base, dbQueryFn: async () => ({ rows: [] }), readiness: async () => ({ httpStatus: 200, body: { status: "ok", components: { db: "ok" } } }) },
      false,
    );
    const r = await app.inject({ method: "GET", url: "/ready" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ status: "ok", components: { db: "ok" } });
    await app.close();
  });
});
