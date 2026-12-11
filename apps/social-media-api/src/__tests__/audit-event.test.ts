// ADR-006 D-P4-4: every audit_log row the service writes leaves one audit.event.v1 in public.event_outbox in the same
// transaction (rolled back together); POST /internal/outbox/sweep is OIDC-guarded (401) and sweeps the relay.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryTransport, validatePlatformEvent } from "@puda/api-core";
import { buildApp } from "../app";
import { pool, query } from "../db";
import { insertAuditRow } from "../events/audit-events";
import { startOutboxRelay, stopOutboxRelay } from "../events/event-relay";
import { SmAuditWriter } from "../workflow-bridge/audit-writer";
import { buildTestApp, getAuthToken, authInject, SEED_USERS, type TestApp } from "../test-helpers";
import { DB_READY } from "../test-db-ready";

const AUDIENCE = "https://social-media.example/internal";
const verifyToken = async (token: string, audience: string) => {
  if (token !== "good-oidc" || audience !== AUDIENCE) throw new Error("rejected");
  return {};
};

async function outboxRow(auditId: string) {
  const r = await query(`SELECT topic, event_key, ordering_key, envelope FROM event_outbox WHERE topic = 'audit.event.v1' AND event_key = $1`, [auditId]);
  return r.rows[0] as { topic: string; event_key: string; ordering_key: string; envelope: any } | undefined;
}

async function waitFor<T>(fn: () => Promise<T | undefined | null>, ms = 3000): Promise<T | undefined | null> {
  const end = Date.now() + ms;
  let v = await fn();
  while (!v && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 25));
    v = await fn();
  }
  return v;
}

describe("audit.event.v1 in the social-media outbox (D-P4-4)", () => {
  let app: TestApp;
  let token: string;

  beforeAll(async () => {
    if (!DB_READY) return;
    app = await buildTestApp();
    const t = await getAuthToken(app, SEED_USERS.admin.username, SEED_USERS.admin.password);
    if (!t) throw new Error("LOGIN_FAILED");
    token = t;
  });

  afterAll(async () => {
    await app?.close();
  });

  it.skipIf(!DB_READY)("an audited request leaves its audit_log row and one audit.event.v1 with the same id", async () => {
    const res = await authInject(app, token, "POST", "/api/v1/cases", { title: "D-P4-4 audit event case" });
    expect(res.statusCode).toBe(201);
    const requestId = String(res.headers["x-request-id"]);
    const row = await waitFor(async () => (await query(`SELECT audit_id, entity_type, event_type FROM audit_log WHERE request_id = $1 AND event_type = 'CREATE'`, [requestId])).rows[0]);
    expect(row).toBeTruthy();
    const ob = await outboxRow(row!.audit_id);
    expect(ob).toBeTruthy();
    expect(ob!.topic).toBe("audit.event.v1");
    expect(ob!.event_key).toBe(row!.audit_id);
    expect(ob!.ordering_key).toBe(row!.audit_id);
    const env = validatePlatformEvent("audit.event.v1", ob!.envelope);
    expect(env.producer).toBe("social-media");
    expect(env.correlation_id).toBe(requestId);
    expect(env.actor.kind).toBe("user");
    expect(Object.keys(env.data).sort()).toEqual(["action", "audit_id", "outcome", "resource"]);
    expect(env.data).toMatchObject({ audit_id: row!.audit_id, action: "cases.create", outcome: "success", resource: { type: "cases" } });
    // exactly one event per audit row
    expect((await query(`SELECT count(*)::int AS n FROM event_outbox WHERE topic = 'audit.event.v1' AND event_key = $1`, [row!.audit_id])).rows[0].n).toBe(1);
  });

  it.skipIf(!DB_READY)("a workflow audit row and its event share the transaction: both roll back together", async () => {
    const client = await pool.connect();
    const entityId = "6b7c8d9e-0f1a-4b2c-8d3e-4f5a6b7c8d9e";
    let auditId: string;
    try {
      await client.query("BEGIN");
      await new SmAuditWriter().writeTransitionEvent(
        { entityType: "sm_alert", entityId },
        "NEW", "TRIAGED", "TRIAGE",
        { actorId: "8a1b2c3d-0000-4000-8000-000000000001", actorType: "OFFICER", roles: [] },
        undefined,
        { client },
      );
      auditId = (await client.query(`SELECT audit_id FROM audit_log WHERE entity_id = $1 ORDER BY created_at DESC LIMIT 1`, [entityId])).rows[0].audit_id;
      const inTx = await client.query(`SELECT envelope FROM event_outbox WHERE topic = 'audit.event.v1' AND event_key = $1`, [auditId]);
      expect(inTx.rows).toHaveLength(1);
      expect(inTx.rows[0].envelope.data).toMatchObject({ action: "sm_alert.state_changed", resource: { type: "sm_alert", id: entityId } });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect((await query(`SELECT 1 FROM audit_log WHERE audit_id = $1`, [auditId])).rows).toHaveLength(0);
    expect(await outboxRow(auditId)).toBeUndefined();
  });

  it.skipIf(!DB_READY)("a direct pool audit write commits its row and event together", async () => {
    const entityId = "7c8d9e0f-1a2b-4c3d-9e4f-5a6b7c8d9e0f";
    const r = await insertAuditRow(
      pool,
      `INSERT INTO audit_log (entity_type, entity_id, event_type, from_state, to_state, actor_type, actor_id, remarks)
       VALUES ('sm_case', $1, 'SUPERVISOR_CLOSE', 'OPEN', 'CLOSED', 'OFFICER', $2, 'probe') RETURNING audit_id`,
      [entityId, "8a1b2c3d-0000-4000-8000-000000000001"],
      { entityType: "sm_case", entityId, eventType: "SUPERVISOR_CLOSE", correlationId: "0123456789abcdef0123" },
    );
    const auditId = r.rows[0].audit_id;
    const ob = await outboxRow(auditId);
    expect(ob?.envelope.data).toEqual({ audit_id: auditId, action: "sm_case.supervisor_close", outcome: "success", resource: { type: "sm_case", id: entityId } });
    expect(ob?.envelope.actor).toEqual({ sub: "social-media", kind: "service" });
    expect(ob?.envelope.scope).toEqual({ tenant: "ap-police", nodes: ["ap"] });
  });

  it.skipIf(!DB_READY)("POST /internal/outbox/sweep: 401 without / with a bad bearer, 503 relay disabled, 200 after a sweep", async () => {
    const a = await buildApp(false, { env: { ...process.env, INTERNAL_OIDC_AUDIENCE: AUDIENCE }, verifyToken });
    try {
      expect((await a.inject({ method: "POST", url: "/internal/outbox/sweep" })).statusCode).toBe(401);
      expect((await a.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer bad" } })).statusCode).toBe(401);
      const off = await a.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer good-oidc" } });
      expect(off.statusCode).toBe(503);
      expect(off.json().error.code).toBe("RELAY_DISABLED");

      const transport = memoryTransport();
      startOutboxRelay({ pool, transport, env: { OUTBOX_RELAY_INTERVAL_MS: "60000" } });
      // the relay starts once the topics exist (ensureTopics); then a sweep publishes the pending audit events
      let body: { published: number; failed: number } | null = null;
      for (let i = 0; i < 40; i++) {
        const res = await a.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer good-oidc" } });
        expect(res.statusCode).toBe(200);
        body = res.json();
        if (transport.published.some((m) => m.topic === "audit.event.v1")) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(body).toEqual({ published: expect.any(Number), failed: 0 });
      expect(transport.published.some((m) => m.topic === "audit.event.v1")).toBe(true);
    } finally {
      await stopOutboxRelay();
      await a.close();
    }
  });
});
