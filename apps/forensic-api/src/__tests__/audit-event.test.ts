/**
 * ADR-006 D-P4-4 (P4-04): every forensic audit_event row enqueues exactly one audit.event.v1 in public.event_outbox,
 * in the same transaction (event_key = audit_id = audit_event_id; data ids/classification only), and Cloud Scheduler
 * sweeps the outbox through POST /internal/outbox/sweep (OIDC only, 401 otherwise).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { validatePlatformEvent } from "@puda/api-core";
import { buildApp } from "../app";
import { getClient, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { AUDIT_TOPIC, signoffAuditInput } from "../services/audit-events";
import { stopOutboxRelay } from "../services/event-relay";
import { ForensicAuditWriter } from "../workflow-bridge/audit-writer";
import { forensicSignoff } from "../ai-signoff";
import { inject } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { newCase, setupFr012, type Fr012Ctx } from "./fr012-helpers";

let ctx: Fr012Ctx;
let caseId: string;

beforeAll(async () => {
  if (!DB_READY) return;
  ctx = await setupFr012();
  caseId = await newCase(ctx.gntUnit.unitId);
}, 60_000);

afterAll(async () => {
  await ctx?.app.close();
  await stopOutboxRelay();
  vi.unstubAllEnvs();
});

async function outboxFor(auditId: string) {
  return (await query(`SELECT topic, event_key, ordering_key, envelope FROM event_outbox WHERE topic = $1 AND event_key = $2`, [AUDIT_TOPIC, auditId])).rows;
}

async function waitFor<T>(fn: () => Promise<T | undefined>): Promise<T | undefined> {
  for (let i = 0; i < 100; i++) {
    const v = await fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  return undefined;
}

describe("audit.event.v1 from forensic audit rows (D-P4-4)", () => {
  it.skipIf(!DB_READY)("an audited request leaves its audit_event row and one audit.event.v1 in the outbox", async () => {
    const res = await inject(ctx.app, ctx.supA.token, "GET", `/api/v1/cases/${caseId}`);
    const requestId = String(res.headers["x-request-id"]);
    const row = await waitFor(async () => (await query(`SELECT audit_event_id, event_type, entity_type FROM audit_event WHERE request_id = $1`, [requestId])).rows[0]);
    expect(row, "audit row").toBeDefined();
    const rows = await waitFor(async () => {
      const r = await outboxFor(row.audit_event_id);
      return r.length ? r : undefined;
    });
    expect(rows).toHaveLength(1);
    const env = rows![0].envelope;
    expect(rows![0].ordering_key).toBe(row.audit_event_id);
    expect(env.schema).toBe("audit.event.v1");
    expect(() => validatePlatformEvent("audit.event.v1", env)).not.toThrow();
    expect(env.producer).toBe("forensic");
    expect(env.event_key).toBe(row.audit_event_id);
    expect(env.correlation_id).toBe(requestId);
    expect(env.actor.kind).toBe("user");
    expect(Object.keys(env.data).sort()).toEqual(["action", "audit_id", "outcome", "resource"]);
    expect(env.data).toMatchObject({ audit_id: row.audit_event_id, action: "cases.read", outcome: "success", resource: { type: "cases", id: caseId } });
  });

  it.skipIf(!DB_READY)("workflow audit writer: row and event share the caller's transaction (rollback removes both, commit keeps both)", async () => {
    const writer = new ForensicAuditWriter();
    const entityId = randomUUID();
    const write = async (commit: boolean) => {
      const c = await getClient();
      try {
        await c.query("BEGIN");
        await writer.writeTransitionEvent(
          { entityType: "forensic_case", entityId }, "DRAFT", "ACTIVE", "ACTIVATE",
          { actorId: ctx.supA.userId, actorType: "OFFICER", roles: [] }, undefined, { client: c } as never,
        );
        await c.query(commit ? "COMMIT" : "ROLLBACK");
      } finally {
        c.release();
      }
    };
    const ids = async () => (await query(`SELECT audit_event_id FROM audit_event WHERE entity_id = $1`, [entityId])).rows.map((r) => r.audit_event_id as string);

    await write(false);
    expect(await ids()).toEqual([]);
    expect((await query(`SELECT count(*)::int AS n FROM event_outbox WHERE topic = $1 AND envelope->'data'->'resource'->>'id' = $2`, [AUDIT_TOPIC, entityId])).rows[0].n).toBe(0);

    await write(true);
    const [auditId] = await ids();
    expect(auditId).toBeDefined();
    const rows = await outboxFor(auditId);
    expect(rows).toHaveLength(1);
    expect(rows[0].envelope.data).toEqual({ audit_id: auditId, action: "forensic_case.state_changed", outcome: "success", resource: { type: "forensic_case", id: entityId } });
  });

  it.skipIf(!DB_READY)("ai-signoff audit adapter: inside a rolled-back transaction neither the row nor the event survives", async () => {
    const outputId = randomUUID();
    const c = await getClient();
    try {
      await c.query("BEGIN");
      await forensicSignoff.auditRaiseInTx({ outputId, outputType: "DRAFTED_DOCUMENT", subjectRef: "", requestedBy: ctx.supA.username, requestId: randomUUID(), actorUserId: ctx.supA.userId }, c);
      const inTx = (await c.query(`SELECT audit_event_id FROM audit_event WHERE entity_id = $1`, [outputId])).rows;
      expect(inTx).toHaveLength(1);
      expect((await c.query(`SELECT count(*)::int AS n FROM event_outbox WHERE topic = $1 AND event_key = $2`, [AUDIT_TOPIC, inTx[0].audit_event_id])).rows[0].n).toBe(1);
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
    expect((await query(`SELECT count(*)::int AS n FROM audit_event WHERE entity_id = $1`, [outputId])).rows[0].n).toBe(0);
    expect((await query(`SELECT count(*)::int AS n FROM event_outbox WHERE topic = $1 AND envelope->'data'->'resource'->>'id' = $2`, [AUDIT_TOPIC, outputId])).rows[0].n).toBe(0);
  });

  it("maps an ai-signoff audit row to the event input", () => {
    expect(signoffAuditInput({ auditId: "a", eventType: "SIGNOFF_DENIED", action: "signoff.submit", outcome: "DENIED", entityType: "ai_output", entityId: "e", actor: "si.one", scopePaths: ["ap.x"], requestId: "r" }))
      .toEqual({ auditId: "a", action: "signoff.submit", outcome: "denied", resourceType: "ai_output", resourceId: "e", actorSub: "si.one", scopeNodes: ["ap.x"], correlationId: "r" });
  });
});

describe("POST /internal/outbox/sweep (OIDC, D-P4-4)", () => {
  it.skipIf(!DB_READY)("401 without / with an invalid bearer; 503 while the relay is disabled; 200 with the sweep result", async () => {
    // A real sweep here would publish rows other test files (finding-event) sweep with their own transport, so the
    // 200 path runs a stub sweep; the default (in-process relay, disabled without EVENT_TRANSPORT) answers 503.
    const env = { ...process.env, INTERNAL_OIDC_AUDIENCE: "https://forensic.test/internal" };
    const verifyToken = async (token: string, audience: string) => {
      if (token !== "good-oidc" || audience !== "https://forensic.test/internal") throw new Error("invalid");
      return {};
    };
    const url = "/internal/outbox/sweep";
    const bearer = { authorization: "Bearer good-oidc" };
    const app = await buildApp(false, { env, verifyToken });
    try {
      expect((await app.inject({ method: "POST", url })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url, headers: { authorization: "Bearer bad" } })).statusCode).toBe(401);
      await stopOutboxRelay();
      const off = await app.inject({ method: "POST", url, headers: bearer });
      expect(off.statusCode).toBe(503);
      expect(off.json().error.code).toBe("RELAY_DISABLED");
    } finally {
      await app.close();
    }
    let sweeps = 0;
    const stubbed = await buildApp(false, { env, verifyToken, sweep: async () => (sweeps++, { published: 3, failed: 0 }) });
    try {
      expect((await stubbed.inject({ method: "POST", url })).statusCode).toBe(401);
      expect(sweeps).toBe(0);
      const ok = await stubbed.inject({ method: "POST", url, headers: bearer });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json()).toEqual({ published: 3, failed: 0 });
      expect(sweeps).toBe(1);
    } finally {
      await stubbed.close();
    }
  });
});
