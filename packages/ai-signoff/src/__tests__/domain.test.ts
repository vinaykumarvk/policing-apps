/**
 * Domain-app sign-off client (ADR-006 P3 D-P3-6): the generic helpers the dopams / forensic / social-media APIs share.
 * Pure — a recording fake client stands in for pg (the domain handler tests stay in the apps).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import {
  DOMAIN_AUDIT_TABLES,
  TRANSITION_FAILURE_POLICIES,
  ZERO_UUID,
  createDomainSignoff,
  localActor,
  localUserId,
  refuseIfAlreadySigned,
  sendGateError,
  transitionOrThrow,
  type DelegationAuthFactories,
  type ExecuteTransition,
} from "../domain";
import { SignoffError } from "../errors";
import type { LegacyStateRegistry, SignoffAuditEntry } from "../types";

type Call = { sql: string; params?: unknown[] };
function fakeDb(rowsFor: (sql: string, params?: unknown[]) => unknown[] | Error = () => []) {
  const calls: Call[] = [];
  const db = {
    calls,
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      const r = rowsFor(sql, params);
      if (r instanceof Error) throw r;
      return { rows: r, rowCount: r.length };
    },
  };
  return db as typeof db & PoolClient & Pool;
}

function errOf(fn: () => unknown): { code?: string; statusCode?: number; message?: string } {
  try {
    fn();
  } catch (e) {
    return e as SignoffError;
  }
  return {};
}
async function rejectOf(p: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message?: string }> {
  try {
    await p;
  } catch (e) {
    return e as SignoffError;
  }
  return {};
}

const U1 = "11111111-1111-4111-8111-111111111111";
const OUT = "22222222-2222-4222-8222-222222222222";

afterEach(() => vi.restoreAllMocks());

describe("localUserId / localActor (signer's local account by platform username)", () => {
  it("localUserId returns the user_id, null when the username has no account", async () => {
    const db = fakeDb((_s, p) => (p?.[0] === "sp.guntur" ? [{ user_id: U1 }] : []));
    expect(await localUserId(db, "sp.guntur")).toBe(U1);
    expect(await localUserId(db, "nobody")).toBeNull();
    expect(db.calls[0].sql).toMatch(/FROM user_account WHERE username = \$1 LIMIT 1/);
  });

  it("localActor returns id + role keys of an ACTIVE account; exact username match by default", async () => {
    const db = fakeDb(() => [{ user_id: U1, roles: ["SUPERVISOR"] }]);
    expect(await localActor(db, "sp.guntur")).toEqual({ userId: U1, roles: ["SUPERVISOR"] });
    expect(db.calls[0].sql).toMatch(/WHERE u\.username = \$1 AND u\.is_active IS NOT FALSE/);
    expect(db.calls[0].sql).not.toMatch(/lower\(/);
  });

  it("localActor caseInsensitive matches lower(username) (social-media)", async () => {
    const db = fakeDb(() => [{ user_id: U1, roles: [] }]);
    await localActor(db, "SP.Guntur", { caseInsensitive: true });
    expect(db.calls[0].sql).toMatch(/lower\(u\.username\) = lower\(\$1\)/);
    expect(db.calls[0].params).toEqual(["SP.Guntur"]);
  });

  it("localActor without an account → 403 FORBIDDEN 'No local account for the signer'", async () => {
    const e = await rejectOf(localActor(fakeDb(), "ghost"));
    expect([e.code, e.statusCode, e.message]).toEqual(["FORBIDDEN", 403, "No local account for the signer"]);
  });
});

describe("transitionOrThrow (workflow transition on the sign-off client)", () => {
  const actor = { userId: U1, roles: ["SUPERVISOR"] };
  it("passes the sign-off client, actor type OFFICER and the actor's roles; returns the new state", async () => {
    const client = fakeDb();
    const exec = vi.fn<ExecuteTransition>(async () => ({ success: true, newStateId: "ESCALATED" }));
    const s = await transitionOrThrow(exec, client, { entityId: OUT, entityType: "sm_alert", transitionId: "ESCALATE", actor, remarks: "r" }, TRANSITION_FAILURE_POLICIES.gateAware);
    expect(s).toBe("ESCALATED");
    expect(exec).toHaveBeenCalledWith(OUT, "sm_alert", "ESCALATE", U1, "OFFICER", ["SUPERVISOR"], "r", undefined, client);
  });

  it("a failed result throws the policy's error", async () => {
    const exec: ExecuteTransition = async () => ({ success: false, error: "INVALID_STATE" });
    const e = await rejectOf(transitionOrThrow(exec, fakeDb(), { entityId: OUT, entityType: "x", transitionId: "T", actor }, TRANSITION_FAILURE_POLICIES.fixedMessages));
    expect(e).toBeInstanceOf(SignoffError);
    expect([e.code, e.message]).toEqual(["INVALID_STATE", "Transition is not allowed from the current state"]);
  });

  const p = TRANSITION_FAILURE_POLICIES;
  const code = (err: Error) => (err as SignoffError).code;
  it("taxonomy policy (dopams)", () => {
    expect(code(p.taxonomy("ENTITY_NOT_FOUND"))).toBe("NOT_FOUND");
    expect(code(p.taxonomy("TRANSITION_NOT_FOUND"))).toBe("TRANSITION_NOT_FOUND");
    expect(code(p.taxonomy("INVALID_STATE"))).toBe("INVALID_STATE");
    for (const e of ["UNAUTHORIZED_ROLE", "UNAUTHORIZED_ACTOR_TYPE", "INVALID_TRIGGER"]) expect(code(p.taxonomy(e))).toBe("FORBIDDEN");
    expect(code(p.taxonomy("AI_GATE_SIGNOFF_REQUIRED: output not signed"))).toBe("AI_GATE_SIGNOFF_REQUIRED");
    expect(code(p.taxonomy("AI_GATE_UNKNOWN_CODE: x"))).toBe("INTERNAL_ERROR");
    expect(code(p.taxonomy("SOMETHING_ELSE"))).toBe("INTERNAL_ERROR");
    expect(code(p.taxonomy(undefined))).toBe("INTERNAL_ERROR");
  });

  it("fixedMessages policy (forensic)", () => {
    const m = (e: string | undefined) => {
      const x = p.fixedMessages(e) as SignoffError;
      return [x.code, x.message];
    };
    expect(m("TRANSITION_NOT_FOUND")).toEqual(["TRANSITION_NOT_FOUND", "Transition not found"]);
    expect(m("INVALID_STATE")).toEqual(["INVALID_STATE", "Transition is not allowed from the current state"]);
    expect(m("ENTITY_NOT_FOUND")).toEqual(["NOT_FOUND", "Not found"]);
    for (const e of ["GUARD_FAILED", "UNAUTHORIZED_ROLE", "UNAUTHORIZED_ACTOR_TYPE", "FORBIDDEN"]) {
      expect(m(e)).toEqual(["FORBIDDEN", "Your role may not perform this transition"]);
    }
    expect(m("AI_GATE_NOT_SIGNED: x")).toEqual(["CONFLICT", "Transition failed"]);
    expect(m(undefined)).toEqual(["CONFLICT", "Transition failed"]);
  });

  it("gateAware policy (social-media): trigger messages re-thrown as P0001", () => {
    const g = p.gateAware("AI_GATE_ORIGIN_ONE_WAY: relabel refused") as Error & { code?: string };
    expect(g).not.toBeInstanceOf(SignoffError);
    expect([g.code, g.message]).toEqual(["P0001", "AI_GATE_ORIGIN_ONE_WAY: relabel refused"]);
    expect((p.gateAware("AUDIT_APPEND_ONLY") as Error & { code?: string }).code).toBe("P0001");
    expect(code(p.gateAware("ENTITY_NOT_FOUND"))).toBe("NOT_FOUND");
    expect(code(p.gateAware("TRANSITION_NOT_FOUND"))).toBe("TRANSITION_NOT_FOUND");
    expect(code(p.gateAware("INVALID_STATE"))).toBe("INVALID_STATE");
    const f = p.gateAware("GUARD_FAILED") as SignoffError;
    expect([f.code, f.message]).toEqual(["FORBIDDEN", "Your role may not perform this transition"]);
    const c = p.gateAware(undefined) as SignoffError;
    expect([c.code, c.statusCode, c.message]).toEqual(["CONFLICT", 409, "The transition could not be applied"]);
  });
});

describe("refuseIfAlreadySigned", () => {
  it("does not query when the row is not approved or not linked", async () => {
    const db = fakeDb();
    await refuseIfAlreadySigned(db, false, OUT);
    await refuseIfAlreadySigned(db, true, null);
    expect(db.calls).toHaveLength(0);
  });
  it("approved + linked to a signed output → 409 AI_SIGNOFF_NOT_PENDING", async () => {
    for (const status of ["SIGNED_CONCUR", "SIGNED_MODIFIED"]) {
      const e = await rejectOf(refuseIfAlreadySigned(fakeDb(() => [{ status }]), true, OUT));
      expect(e.code).toBe("AI_SIGNOFF_NOT_PENDING");
    }
  });
  it("approved + linked to an unsigned output (pre-gate / expired) may still be signed", async () => {
    await expect(refuseIfAlreadySigned(fakeDb(() => [{ status: "EXPIRED" }]), true, OUT)).resolves.toBeUndefined();
  });
});

describe("sendGateError", () => {
  function fakeReply() {
    const r = { status: 0, body: undefined as unknown, code(n: number) { r.status = n; return r; }, send(b: unknown) { r.body = b; return r; } };
    return r;
  }
  it("a taxonomy error keeps its status, code and message", () => {
    const reply = fakeReply();
    const log = { error: vi.fn() };
    sendGateError(reply as never, new SignoffError("CONFLICT", 409, "nope"), log);
    expect([reply.status, reply.body]).toEqual([409, { error: "CONFLICT", message: "nope", statusCode: 409 }]);
    expect(log.error).not.toHaveBeenCalled();
  });
  it("anything else → 500 without developer text, logged", () => {
    const reply = fakeReply();
    const log = { error: vi.fn() };
    sendGateError(reply as never, new Error("relation x does not exist"), log);
    expect(reply.status).toBe(500);
    expect(reply.body).toEqual({ error: "INTERNAL_ERROR", message: "An unexpected error occurred", statusCode: 500 });
    expect(log.error).toHaveBeenCalledOnce();
  });
});

describe("createDomainSignoff (audit adapter + wiring)", () => {
  const registry: LegacyStateRegistry = {};
  const authz: DelegationAuthFactories = { createDelegationAuth: vi.fn(() => async () => undefined), createJwksResolver: vi.fn(() => null) };
  const entry = (over: Partial<SignoffAuditEntry> = {}): SignoffAuditEntry =>
    ({ action: "signoff.submit", outcome: "ALLOWED", resource: `ai_output:${OUT}`, actorUserId: "sp.guntur", requestId: "req-1", scopePaths: ["ap"], detail: { d: 1 }, ...over }) as SignoffAuditEntry;

  it("refuses an audit table outside the allow-list (no SQL interpolation of arbitrary names)", () => {
    expect(DOMAIN_AUDIT_TABLES).toEqual(["audit_event", "audit_log"]);
    expect(errOf(() => createDomainSignoff({ app: "dopams", pool: fakeDb(), auditTable: "x; drop" as never, registry, authz })).message).toMatch(/unknown audit table/);
  });

  it("auditSignoff writes one row into the app's audit table with the event type of the outcome", async () => {
    const pool = fakeDb();
    const s = createDomainSignoff({ app: "social-media", pool, auditTable: "audit_log", registry, authz });
    await s.auditSignoff(entry());
    await s.auditSignoff(entry({ outcome: "DENIED", resource: "ai_output:not-a-uuid" }));
    await s.auditSignoff(entry({ action: "ai_output_type.update", outcome: "ERROR" }));
    expect(pool.calls.map((c) => c.sql.match(/INSERT INTO (\w+)/)?.[1])).toEqual(["audit_log", "audit_log", "audit_log"]);
    expect(pool.calls.map((c) => c.params?.[1])).toEqual(["SIGNOFF_SUBMIT", "SIGNOFF_DENIED", "AI_OUTPUT_TYPE_UPDATE"]);
    expect(pool.calls.map((c) => c.params?.[6])).toEqual([200, 403, 500]);
    expect(pool.calls[0].params?.[0]).toBe(OUT);
    expect(pool.calls[1].params?.[0]).toBe(ZERO_UUID);
    expect(JSON.parse(pool.calls[0].params?.[4] as string)).toEqual({ d: 1, action: "signoff.submit", outcome: "ALLOWED", resource: `ai_output:${OUT}`, actor: "sp.guntur", scopePaths: ["ap"] });
  });

  it("a failed audit write is logged with audit_write_failed_total, never thrown", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const s = createDomainSignoff({ app: "dopams", pool: fakeDb(() => new Error("db down")), auditTable: "audit_event", registry, authz });
    await expect(s.auditSignoff(entry())).resolves.toBeUndefined();
    await expect(s.auditRaise({ outputId: OUT, outputType: "ESCALATION", subjectRef: `alert:${U1}`, requestedBy: "x", requestId: "r" })).resolves.toBeUndefined();
    await expect(s.auditExpired(3)).resolves.toBeUndefined();
    const recs = err.mock.calls.map((c) => JSON.parse(c[0] as string));
    expect(recs).toEqual([
      { level: "error", app: "dopams", action: "signoff.submit", metric: "audit_write_failed_total", error: "db down" },
      { level: "error", app: "dopams", action: "ai_output.raise", metric: "audit_write_failed_total", error: "db down" },
      { level: "error", app: "dopams", action: "ai_output.expire", metric: "audit_write_failed_total", error: "db down" },
    ]);
  });

  it("auditRaise: AI_OUTPUT_RAISE with ids and types only; a non-uuid actor falls back to the zero uuid", async () => {
    const pool = fakeDb();
    const s = createDomainSignoff({ app: "forensic", pool, auditTable: "audit_event", registry, authz });
    await s.auditRaise({ outputId: OUT, outputType: "DRAFTED_DOCUMENT", subjectRef: `report:${U1}`, requestedBy: "io.x", requestId: "r", actorUserId: "nope" });
    const c = pool.calls[0];
    expect(c.sql).toMatch(/INSERT INTO audit_event .*'AI_OUTPUT_RAISE'/s);
    expect(c.params).toEqual([OUT, null, ZERO_UUID, JSON.stringify({ action: "ai_output.raise", outputType: "DRAFTED_DOCUMENT", subjectRef: `report:${U1}`, requestedBy: "io.x" }), "r"]);
  });

  it("auditRaiseInTx: inside a SAVEPOINT; a failed write rolls back to it and is logged", async () => {
    const s = createDomainSignoff({ app: "social-media", pool: fakeDb(), auditTable: "audit_log", registry, authz });
    const ok = fakeDb();
    await s.auditRaiseInTx({ outputId: OUT, outputType: "ESCALATION", subjectRef: "s", requestedBy: "x", requestId: "r", actorUserId: U1 }, ok);
    expect(ok.calls.map((c) => c.sql.split(" (")[0].trim())).toEqual(["SAVEPOINT ai_output_raise_audit", "INSERT INTO audit_log", "RELEASE SAVEPOINT ai_output_raise_audit"]);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const bad = fakeDb((sql) => (sql.startsWith("INSERT") ? new Error("boom") : []));
    await s.auditRaiseInTx({ outputId: OUT, outputType: "ESCALATION", subjectRef: "s", requestedBy: "x", requestId: "r" }, bad);
    expect(bad.calls.map((c) => c.sql.split(" (")[0].trim())).toEqual(["SAVEPOINT ai_output_raise_audit", "INSERT INTO audit_log", "ROLLBACK TO SAVEPOINT ai_output_raise_audit"]);
    expect(JSON.parse(err.mock.calls[0][0] as string)).toMatchObject({ app: "social-media", action: "ai_output.raise", metric: "audit_write_failed_total" });
  });

  it("auditExpired: AI_OUTPUT_EXPIRE by SYSTEM with the count", async () => {
    const pool = fakeDb();
    await createDomainSignoff({ app: "dopams", pool, auditTable: "audit_event", registry, authz }).auditExpired(7);
    expect(pool.calls[0].sql).toMatch(/INSERT INTO audit_event .*'AI_OUTPUT_EXPIRE', 'SYSTEM'/s);
    expect(pool.calls[0].params).toEqual([ZERO_UUID, JSON.stringify({ action: "ai_output.expire", expired: 7 })]);
  });

  it("legacyDeps carries app, pool, the registry (default or given) and the audit adapter", async () => {
    const pool = fakeDb();
    const s = createDomainSignoff({ app: "forensic", pool, auditTable: "audit_event", registry, authz });
    const d = s.legacyDeps();
    expect([d.app, d.pool, d.legacyStateRegistry]).toEqual(["forensic", pool, registry]);
    const other: LegacyStateRegistry = { t: "NO_LEGACY_STATE" };
    expect(s.legacyDeps(other).legacyStateRegistry).toBe(other);
    await d.audit(entry());
    expect(pool.calls).toHaveLength(1);
  });

  it("registerDelegationAuth: createDelegationAuth(app) on /api/v1/ai-outputs with the platform token keys, as an onRequest hook", () => {
    const hook = async () => undefined;
    const f: DelegationAuthFactories = { createDelegationAuth: vi.fn(() => hook), createJwksResolver: vi.fn(() => "JWKS") };
    const s = createDomainSignoff({
      app: "social-media",
      pool: fakeDb(),
      auditTable: "audit_log",
      registry,
      authz: f,
      env: { PLATFORM_TOKEN_JWKS_URL: "http://jwks.test/keys" },
    });
    const app = { log: { tag: "log" }, addHook: vi.fn() };
    s.registerDelegationAuth(app as never);
    expect(f.createJwksResolver).toHaveBeenCalledWith({ publicKeysJson: undefined, jwksUrl: "http://jwks.test/keys", cacheSeconds: 300 });
    const [appId, opts] = (f.createDelegationAuth as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(appId).toBe("social-media");
    expect(opts).toMatchObject({ jwks: "JWKS", routePrefix: "/api/v1/ai-outputs", log: app.log });
    expect(app.addHook).toHaveBeenCalledWith("onRequest", hook);
  });

  it("the delegation findLocalUser resolves an ACTIVE local account by username", async () => {
    const pool = fakeDb((_s, p) => (p?.[0] === "sp.guntur" ? [{ user_id: U1, user_type: "OFFICER", unit_id: null }] : []));
    const f: DelegationAuthFactories = { createDelegationAuth: vi.fn(() => async () => undefined), createJwksResolver: vi.fn(() => null) };
    createDomainSignoff({ app: "dopams", pool, auditTable: "audit_event", registry, authz: f }).registerDelegationAuth({ log: {}, addHook: vi.fn() } as never);
    const { findLocalUser } = (f.createDelegationAuth as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(await findLocalUser("sp.guntur")).toEqual({ userId: U1, userType: "OFFICER", unitId: null });
    expect(await findLocalUser("ghost")).toBeNull();
    expect(pool.calls[0].sql).toMatch(/is_active IS NOT FALSE/);
  });

  it("startupRegistryCheck: true when complete; logs and exits 1 when a trg_gate table has no handler", async () => {
    const s = createDomainSignoff({ app: "dopams", pool: fakeDb(), auditTable: "audit_event", registry, authz });
    const exit = vi.fn();
    const log = { error: vi.fn() };
    expect(await s.startupRegistryCheck(registry, fakeDb(() => []), exit, log)).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(await s.startupRegistryCheck(registry, fakeDb(() => [{ relname: "alert" }]), exit, log)).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    expect(log.error).toHaveBeenCalledWith(
      { app: "dopams", code: "INTERNAL_ERROR", error: "AI_SIGNOFF_REGISTRY_INCOMPLETE: alert" },
      "sign-off registry incomplete — refusing to start",
    );
  });
});
