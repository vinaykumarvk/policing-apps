// ADR-006 D-P4-4: audit.event.v1 envelope (ids/classification only, actor/scope/correlation rules), the audit
// transaction helper, the OIDC-guarded /internal/outbox/sweep route and createAuditLogger's transactional mode.
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import {
  AUDIT_EVENT_TOPIC,
  auditAction,
  auditEventId,
  auditOutcomeOfStatus,
  auditPrincipal,
  auditResourceId,
  auditResourceType,
  buildAuditEnvelope,
  inAuditTransaction,
} from "../events/audit";
import { registerOutboxSweepRoute } from "../events/internal-routes";
import { validatePlatformEvent } from "../events/envelope";
import { createAuditLogger } from "../middleware/audit-logger";

const SOURCE = { producer: "dopams", defaultNodes: ["ap"] };
const UUID = "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("audit.event.v1 envelope (D-P4-4)", () => {
  it("builds a valid envelope keyed by the audit id, user actor and principal scope", () => {
    const env = buildAuditEnvelope(SOURCE, {
      auditId: UUID,
      action: "CREATE",
      outcome: "success",
      resourceType: "cases",
      resourceId: UUID,
      actorSub: "8a1b2c3d-0000-4000-8000-000000000001",
      scopeNodes: ["ap.guntur", "bad node!"],
      correlationId: "0123456789abcdef0123",
    });
    expect(validatePlatformEvent(AUDIT_EVENT_TOPIC, env)).toBe(env);
    expect(env.schema).toBe("audit.event.v1");
    expect(env.event_key).toBe(UUID);
    expect(env.data).toEqual({ audit_id: UUID, action: "cases.create", outcome: "success", resource: { type: "cases", id: UUID } });
    expect(env.actor).toEqual({ sub: "8a1b2c3d-0000-4000-8000-000000000001", kind: "user" });
    expect(env.scope).toEqual({ tenant: "ap-police", nodes: ["ap.guntur"] });
    expect(env.correlation_id).toBe("0123456789abcdef0123");
  });

  it("falls back to the service actor, the service default scope and a fresh correlation id", () => {
    const env = buildAuditEnvelope(SOURCE, { auditId: 42, action: "alert.auto_close", outcome: "success", resourceType: "alert", actorSub: "system", correlationId: "req-1" });
    expect(env.actor).toEqual({ sub: "dopams", kind: "service" });
    expect(env.scope.nodes).toEqual(["ap"]);
    expect(env.correlation_id).toMatch(/^[0-9a-f]{32}$/);
    expect(env.data.audit_id).toBe(auditEventId("dopams", 42));
    expect(env.data.resource.id).toBe("none");
  });

  it("derives a stable uuid v5 for non-uuid ids, per producer", () => {
    const a = auditEventId("kavach", "17");
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(auditEventId("kavach", 17)).toBe(a);
    expect(auditEventId("case-fir", 17)).not.toBe(a);
    expect(auditEventId("x", UUID.toUpperCase())).toBe(UUID);
  });

  it("normalises actions, resources and outcomes into the catalogue patterns", () => {
    expect(auditAction("platform.admin.user:create")).toBe("platform.admin.user_create");
    expect(auditAction("query.run")).toBe("query.run");
    expect(auditAction("SIGNOFF_SUBMIT", "ai_output")).toBe("ai_output.signoff_submit");
    expect(auditAction("9x", "1abc")).toBe("r_1abc.9x");
    expect(auditAction("a.".repeat(80))).toMatch(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/);
    expect(auditResourceType("ai-outputs")).toBe("ai_outputs");
    expect(auditResourceType("")).toBe("unknown");
    expect(auditResourceId("POST /api/v1/queries/:id")).toBe("POST_api_v1_queries_:id");
    expect(auditOutcomeOfStatus(201)).toBe("success");
    expect(auditOutcomeOfStatus(403)).toBe("denied");
    expect(auditOutcomeOfStatus(500)).toBe("error");
  });

  it("drops a reason code that does not fit and keeps one that does", () => {
    const ok = buildAuditEnvelope(SOURCE, { auditId: UUID, action: "x.y", outcome: "denied", resourceType: "r", reasonCode: "login_locked" });
    expect(ok.data.reason_code).toBe("LOGIN_LOCKED");
    const no = buildAuditEnvelope(SOURCE, { auditId: UUID, action: "x.y", outcome: "denied", resourceType: "r", reasonCode: "1" });
    expect(no.data.reason_code).toBeUndefined();
  });

  it("reads actor / scope / tenant from a platform principal", () => {
    expect(auditPrincipal({ userId: "00000000-0000-0000-0000-000000000000", username: "si.one", platformScope: { tenant: "ap-police", nodes: ["ap.krishna"] } }))
      .toEqual({ actorSub: "si.one", scopeNodes: ["ap.krishna"], tenant: "ap-police" });
    expect(auditPrincipal(undefined)).toEqual({ actorSub: null, scopeNodes: null, tenant: null });
  });
});

function fakeClient(opts: { inTx?: boolean } = {}) {
  const log: string[] = [];
  let inTx = opts.inTx ?? false;
  const client = {
    released: 0,
    async query(text: string) {
      log.push(text.trim().split(/\s+/).slice(0, 3).join(" "));
      if (text === "SAVEPOINT puda_audit_event" && !inTx) throw Object.assign(new Error("no tx"), { code: "25P01" });
      if (text === "BEGIN") inTx = true;
      if (text === "COMMIT" || text === "ROLLBACK") inTx = false;
      return { rows: [{ audit_id: UUID }], rowCount: 1 };
    },
    release() {
      client.released++;
    },
  };
  return { client, log };
}

describe("inAuditTransaction", () => {
  it("pool: BEGIN … COMMIT on its own client; a throw rolls back", async () => {
    const { client, log } = fakeClient();
    const pool = { query: client.query, connect: async () => client };
    await inAuditTransaction(pool, async (c) => c.query("INSERT a"));
    expect(log).toEqual(["BEGIN", "INSERT a", "COMMIT"]);
    log.length = 0;
    await expect(inAuditTransaction(pool, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(log).toEqual(["BEGIN", "ROLLBACK"]);
    expect(client.released).toBe(2);
  });

  it("client in the caller's transaction: savepoint; a throw rolls back to it", async () => {
    const { client, log } = fakeClient({ inTx: true });
    await inAuditTransaction(client, async (c) => c.query("INSERT a"));
    expect(log).toEqual(["SAVEPOINT puda_audit_event", "INSERT a", "RELEASE SAVEPOINT puda_audit_event"]);
    log.length = 0;
    await expect(inAuditTransaction(client, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(log).toEqual(["SAVEPOINT puda_audit_event", "ROLLBACK TO SAVEPOINT"]);
  });

  it("bare client: its own BEGIN … COMMIT", async () => {
    const { client, log } = fakeClient();
    await inAuditTransaction(client, async (c) => c.query("INSERT a"));
    expect(log).toEqual(["SAVEPOINT puda_audit_event", "BEGIN", "INSERT a", "COMMIT"]);
  });
});

describe("POST /internal/outbox/sweep (OIDC)", () => {
  async function appWith(sweep: () => Promise<{ published: number; failed: number } | null>) {
    const app = Fastify();
    registerOutboxSweepRoute(app, {
      audience: "https://svc.example/internal",
      verifyToken: async (t, aud) => {
        if (t !== "good" || aud !== "https://svc.example/internal") throw new Error("bad");
        return {};
      },
      sweep,
    });
    await app.ready();
    return app;
  }

  it("401 without / with a bad bearer; 200 sweep result; 503 when the relay is disabled", async () => {
    const app = await appWith(async () => ({ published: 2, failed: 0 }));
    expect((await app.inject({ method: "POST", url: "/internal/outbox/sweep" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer bad" } })).statusCode).toBe(401);
    const ok = await app.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer good" } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ published: 2, failed: 0 });
    await app.close();
    const off = await appWith(async () => null);
    expect((await off.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer good" } })).statusCode).toBe(503);
    await off.close();
  });
});

describe("createAuditLogger events mode (D-P4-4)", () => {
  it("writes the audit row and audit.event.v1 in one transaction, then kicks", async () => {
    const { client, log } = fakeClient();
    const enqueued: unknown[] = [];
    let kicked = 0;
    const app = Fastify();
    createAuditLogger({
      queryFn: async () => ({ rows: [], rowCount: 0 }),
      events: {
        getClient: async () => client,
        enqueue: async (_c, input) => {
          enqueued.push(input);
        },
        afterCommit: () => {
          kicked++;
        },
      },
    }).register(app);
    app.post("/api/v1/cases/:id", async () => ({ ok: true }));
    await app.ready();
    await app.inject({ method: "POST", url: `/api/v1/cases/${UUID}`, payload: { a: 1 } });
    for (let i = 0; i < 50 && kicked === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(log[0]).toBe("BEGIN");
    expect(log[1]).toMatch(/^INSERT INTO audit_event/);
    expect(log[2]).toBe("COMMIT");
    expect(enqueued).toEqual([
      expect.objectContaining({ auditId: UUID, action: "CREATE", outcome: "success", resourceType: "cases", resourceId: UUID }),
    ]);
    expect(kicked).toBe(1);
    await app.close();
  });

  it("does not audit POST /internal/outbox/sweep (no new audit point per scheduler sweep)", async () => {
    const calls: unknown[] = [];
    const app = Fastify();
    createAuditLogger({ queryFn: async (_t, p) => (calls.push(p), { rows: [], rowCount: 1 }) }).register(app);
    app.post("/internal/outbox/sweep", async () => ({ published: 0, failed: 0 }));
    app.post("/api/v1/other", async () => ({ ok: true }));
    await app.ready();
    await app.inject({ method: "POST", url: "/internal/outbox/sweep" });
    await app.inject({ method: "POST", url: "/api/v1/other" });
    for (let i = 0; i < 50 && calls.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toHaveLength(1);
    await app.close();
  });
});
