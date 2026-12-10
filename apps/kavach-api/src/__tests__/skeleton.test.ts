// kavach-api skeleton (LLD FR-004 D-4.17, §4.1 config, §4.5/§4.6 readiness, §4.7 audit hook = SU-AUDIT-WRITER /
// TS-AUDIT-01 mechanism; FR-015 §2.3a delegation store). Real kavach DB for /ready and audit_event.
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config";
import { createDelegationStore } from "../auth/delegation-store";
import { apiReadiness } from "../health/api-readiness";
import { buildKavachApp } from "../app";
import { createMemoryObjectStore } from "../storage/object-store";
import { accessCookie, buildTestApp, GUNTUR, platformKeys, testConfig, testDb } from "./helpers";
import { cctnsQueryDb, stubGateway } from "../../test/helpers/query-env";

describe("config (FR-004 §4.1)", () => {
  const base = { KAVACH_DATABASE_URL: "postgres://x@localhost/kavach", CCTNS_QUERY_DATABASE_URL: "postgres://q@localhost/cctns_sim" };
  it("api defaults: port 8086, timeouts, imagePolicy testing", () => {
    expect(loadConfig(base)).toMatchObject({ mode: "api", port: 8086, queryStatementTimeoutMs: 10000, dictionaryTtlSeconds: 600, imagePolicy: "testing" });
  });
  it("FATAL lines name the variable only", () => {
    expect(() => loadConfig({ KAVACH_DATABASE_URL: "postgres://secret-value@h/db" })).toThrow("FATAL: CCTNS_QUERY_DATABASE_URL is required in api mode");
    expect(() => loadConfig({ ...base, KAVACH_MODE: "batch" })).toThrow("FATAL: KAVACH_MODE must be api or worker");
    expect(() => loadConfig({ ...base, QUERY_STATEMENT_TIMEOUT_MS: "999" })).toThrow("FATAL: QUERY_STATEMENT_TIMEOUT_MS must be 1000..60000");
    expect(() => loadConfig({ ...base, KAVACH_DICTIONARY_TTL_SECONDS: "abc" })).toThrow("FATAL: KAVACH_DICTIONARY_TTL_SECONDS must be 30..86400");
    try {
      loadConfig({ KAVACH_DATABASE_URL: "postgres://secret-value@h/db" });
    } catch (e) {
      expect((e as Error).message).not.toContain("secret-value");
    }
  });
  it("worker mode uses KAVACH_WORKER_DATABASE_URL, port 8087, no query DB needed", () => {
    expect(loadConfig({ KAVACH_MODE: "worker", KAVACH_WORKER_DATABASE_URL: "postgres://w@localhost/kavach" })).toMatchObject({
      mode: "worker",
      port: 8087,
      kavachDatabaseUrl: "postgres://w@localhost/kavach",
      queryDatabaseUrl: "",
    });
    expect(() => loadConfig({ KAVACH_MODE: "worker" })).toThrow("FATAL: KAVACH_WORKER_DATABASE_URL is required in worker mode");
  });
});

describe("readiness (FR-004 §4.6)", () => {
  it("critical down → 503 down; non-critical down → 200 degraded; all up → 200 ok; a hung check times out as down", async () => {
    const up = async () => "up" as const;
    const down = async () => {
      throw new Error("x");
    };
    const hang = () => new Promise<"up">(() => undefined);
    expect((await apiReadiness([{ name: "db", critical: true, run: up }])()).body).toEqual({ status: "ok", checks: { db: "up" } });
    const degraded = await apiReadiness([{ name: "db", critical: true, run: up }, { name: "kafka", critical: false, run: down }])();
    expect(degraded).toEqual({ httpStatus: 200, body: { status: "degraded", checks: { db: "up", kafka: "down" } } });
    const dead = await apiReadiness([{ name: "db", critical: true, run: hang }], undefined, 50)();
    expect(dead).toEqual({ httpStatus: 503, body: { status: "down", checks: { db: "down" } } });
  });

  it("GET /ready on the real app (FR-004 §4.6 composition): db + cctns_query_db + dictionary up and a gateway → 200 ok; an unreachable query DB → 503 down (public, no session)", async () => {
    const sim = await cctnsQueryDb("p13_ready");
    const kavach = new Pool({ connectionString: testDb().apiUrl, max: 2 });
    const gw = stubGateway((t, p) => kavach.query(t, p), () => ({ status: 500 }));
    const app = await buildKavachApp(testConfig({ queryDatabaseUrl: sim.query }), {
      logger: false, rateLimitNamespace: randomUUID(), jwks: null, llmProvider: gw.llm,
      objectStore: createMemoryObjectStore(), // FR-005 §4.6: object_store is a critical check (P14)
    });
    const ok = await app.inject({ method: "GET", url: "/ready" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: "ok", checks: { db: "up", cctns_query_db: "up", dictionary: "up", object_store: "up", llm_gateway: "up" }, dictionary: { state: "ready", problems: [] } });
    expect((await app.inject({ method: "GET", url: "/health" })).json()).toEqual({ status: "ok" });
    // ADR-006 D-P2-7 (api-core createApp): a valid edge X-Request-Id is adopted and echoed on every reply (the 401 the
    // auth hook gives an unauthenticated /api/ call, and an unknown non-API path); an invalid one is replaced.
    const reqId = "0123456789abcdef0123456789abcdef";
    expect((await app.inject({ method: "GET", url: "/health", headers: { "x-request-id": reqId } })).headers["x-request-id"]).toBe(reqId);
    const unauthenticated = await app.inject({ method: "GET", url: "/api/v1/no-such-route", headers: { "x-request-id": reqId } });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.headers["x-request-id"]).toBe(reqId);
    const unknown = await app.inject({ method: "GET", url: "/no-such-route", headers: { "x-request-id": reqId } });
    expect(unknown.statusCode).toBeGreaterThanOrEqual(400);
    expect(unknown.headers["x-request-id"]).toBe(reqId);
    const replaced = await app.inject({ method: "GET", url: "/health", headers: { "x-request-id": "bad id;" } });
    expect(replaced.headers["x-request-id"]).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    await app.close();
    await kavach.end();

    const bad = testConfig({ queryDatabaseUrl: "postgres://nobody:wrong@127.0.0.1:1/none" });
    const broken = await buildKavachApp(bad, { logger: false, rateLimitNamespace: randomUUID(), jwks: null });
    const r = await broken.inject({ method: "GET", url: "/ready" });
    expect(r.statusCode).toBe(503);
    // no MINIO_ENDPOINT in the test environment: the object store is down too (fail closed, no network call)
    expect(r.json()).toMatchObject({ status: "down", checks: { db: "up", cctns_query_db: "down", dictionary: "down", object_store: "down" } });
    await broken.close();
  });
});

describe("audit hook (SU-AUDIT-WRITER, FR-004 §4.7; TS-AUDIT-01 mechanism)", () => {
  let app: FastifyInstance;
  let owner: Pool;
  beforeAll(async () => {
    app = await buildTestApp(await platformKeys());
    app.get("/api/v1/test/audited", { config: { auditAction: "test.audited" } }, async (request) => {
      request.auditDetail = { probe: true };
      return { ok: true };
    });
    owner = new Pool({ connectionString: testDb().migratorUrl, max: 2 });
  });
  afterAll(async () => {
    await app?.close();
    await owner?.end();
  });

  it("one audit_event per response of an audited route: ALLOWED with actor + scope, DENIED for 401 (actor anonymous)", async () => {
    const user = `aud_${randomUUID().slice(0, 8)}`;
    const cookie = await accessCookie({ user_id: user, user_type: "PLATFORM_USER", roles: ["sp"], scopePaths: [GUNTUR], postings: [] });
    expect((await app.inject({ method: "GET", url: "/api/v1/test/audited", headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/test/audited" })).statusCode).toBe(401);
    await new Promise((r) => setTimeout(r, 100)); // onResponse runs after the reply
    const allowed = await owner.query(
      "SELECT actor_user_id, resource, scope_paths::text[] AS scope, outcome, detail FROM kavach.audit_event WHERE action = 'test.audited' AND actor_user_id = $1",
      [user],
    );
    expect(allowed.rows).toEqual([{ actor_user_id: user, resource: "GET /api/v1/test/audited", scope: [GUNTUR], outcome: "ALLOWED", detail: { probe: true } }]);
    const denied = await owner.query("SELECT count(*)::int AS n FROM kavach.audit_event WHERE action = 'test.audited' AND actor_user_id = 'anonymous' AND outcome = 'DENIED'");
    expect(denied.rows[0].n).toBeGreaterThanOrEqual(1);
  });

  it("routes without auditAction write nothing", async () => {
    const before = await owner.query("SELECT count(*)::int AS n FROM kavach.audit_event");
    await app.inject({ method: "GET", url: "/health" });
    await new Promise((r) => setTimeout(r, 50));
    const after = await owner.query("SELECT count(*)::int AS n FROM kavach.audit_event");
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });
});

describe("delegation store (FR-015 §2.3a step 4)", () => {
  it("entries expire at expMs (≤ 900 s), are deleted on logout, and the oldest is evicted beyond the cap", () => {
    let t = 1_000_000;
    const store = createDelegationStore({ now: () => t, maxEntries: 3 });
    store.put("a", { username: "u", token: "t-a", expMs: t + 60_000 });
    store.put("b", { username: "u", token: "t-b", expMs: t + 10_000_000 }); // capped at 900 s
    expect(store.get("a")?.token).toBe("t-a");
    t += 61_000;
    expect(store.get("a")).toBeNull();
    t += 900_000;
    expect(store.get("b")).toBeNull();
    store.put("c", { username: "u", token: "t-c", expMs: t + 1000 });
    store.put("d", { username: "u", token: "t-d", expMs: t + 1000 });
    store.put("e", { username: "u", token: "t-e", expMs: t + 1000 });
    store.put("f", { username: "u", token: "t-f", expMs: t + 1000 });
    expect(store.get("c")).toBeNull();
    expect(store.size()).toBe(3);
    expect(store.delete("d")).toBe(true);
    expect(store.get("d")).toBeNull();
    store.put("g", { username: "u", token: "t-g", expMs: t - 1 }); // already expired: not stored
    expect(store.get("g")).toBeNull();
  });
});
