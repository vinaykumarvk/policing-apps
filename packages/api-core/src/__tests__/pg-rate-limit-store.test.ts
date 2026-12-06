// PPB-002 (AM-PPB002): createPgRateLimitStore selection and failure behaviour without a database (the query function is
// a stub; the real-DB behaviour is covered by kavach-api shared-auth-state.test.ts and dopams
// shared-signoff-rate-limit.test.ts).
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { describe, expect, it } from "vitest";
import { createPgRateLimitStore, isAuthStateUnavailable, sendAuthStateUnavailable } from "../security/pg-rate-limit-store";

function stubQuery() {
  const calls: unknown[][] = [];
  const hits = new Map<string, number>();
  const query = async (text: string, params?: unknown[]) => {
    calls.push([text, params]);
    if (text.startsWith("DELETE")) return { rows: [] };
    const key = String(params?.[0]);
    const n = (hits.get(key) ?? 0) + 1;
    hits.set(key, n);
    return { rows: [{ hits: n, ttl_ms: 60_000 }] };
  };
  return { query, calls, hits };
}

async function app(store: unknown) {
  const a = Fastify();
  await a.register(rateLimit, { max: 100, timeWindow: "1 minute", store: store as never });
  a.setErrorHandler((err, _req, reply) => {
    if (isAuthStateUnavailable(err)) return sendAuthStateUnavailable(reply);
    const e = err as { statusCode?: number; code?: string };
    return reply.code(e.statusCode ?? 500).send({ error: e.code ?? "ERROR" });
  });
  a.get("/plain", async () => ({ ok: true }));
  a.post("/signoff", { config: { rateLimit: { max: 2, timeWindow: "1 minute", sharedStore: true } as never } }, async () => ({ ok: true }));
  a.post("/other", { config: { rateLimit: { max: 2, timeWindow: "1 minute" } } }, async () => ({ ok: true }));
  a.get("/health", { config: { rateLimit: { localStore: true } as never } }, async () => ({ ok: true }));
  return a;
}

describe("createPgRateLimitStore", () => {
  it("selective sharing: an in-process global limiter still hands flagged route limiters to the database", async () => {
    const q = stubQuery();
    const a = await app(createPgRateLimitStore({ query: q.query, table: "t", namespace: "ns", shared: (p) => p.sharedStore === true }));
    await a.inject({ method: "GET", url: "/plain" });
    await a.inject({ method: "POST", url: "/other" });
    expect(q.calls).toEqual([]); // neither the global nor an unflagged route limiter touched the database
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await a.inject({ method: "POST", url: "/signoff" })).statusCode);
    expect(codes).toEqual([200, 200, 429]);
    expect([...q.hits.keys()]).toEqual(["ns|POST/signoff-127.0.0.1"]);
    await a.close();
  });

  it("default: every limiter shared, except routes marked localStore", async () => {
    const q = stubQuery();
    const a = await app(createPgRateLimitStore({ query: q.query, table: "kavach.c" }));
    await a.inject({ method: "GET", url: "/plain" });
    await a.inject({ method: "POST", url: "/other" });
    await a.inject({ method: "GET", url: "/health" });
    expect([...q.hits.keys()].sort()).toEqual(["|127.0.0.1", "|POST/other-127.0.0.1"]);
    await a.close();
  });

  it("fail closed: a query error answers 503 AUTH_STATE_UNAVAILABLE with Retry-After", async () => {
    const a = await app(createPgRateLimitStore({ query: () => Promise.reject(new Error("down")), table: "t" }));
    const r = await a.inject({ method: "GET", url: "/plain" });
    expect([r.statusCode, r.json().error, r.headers["retry-after"]]).toEqual([503, "AUTH_STATE_UNAVAILABLE", "5"]);
    expect((await a.inject({ method: "GET", url: "/health" })).statusCode).toBe(200); // probes stay in process
    await a.close();
  });

  it("rejects an unsafe table name and exponentialBackoff", () => {
    expect(() => createPgRateLimitStore({ query: async () => ({ rows: [] }), table: "t; drop table x" })).toThrow(/invalid table/);
    const S = createPgRateLimitStore({ query: async () => ({ rows: [] }), table: "t" });
    expect(() => new S({ exponentialBackoff: true })).toThrow(/exponentialBackoff/);
  });
});
