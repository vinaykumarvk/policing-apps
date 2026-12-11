/**
 * ADR-006 D-P4-4 (P4-04): every dopams audit row enqueues one audit.event.v1 (platform envelope) into public.event_outbox
 * in the same transaction. Covers: the generic request audit logger (audit_event row + outbox row keyed by audit_id,
 * ids-only data, principal actor, request correlation id), the workflow transition writer and the ai-signoff
 * auditRaiseInTx rolled back with their transaction (neither row survives), the report-PDF-style own transaction, and
 * POST /internal/outbox/sweep (OIDC 401, 503 relay disabled, 200 sweep with a memory transport).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { inAuditTransaction, memoryTransport, validatePlatformEvent } from "@puda/api-core";
import { buildApp } from "../app";
import { pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { buildTestApp, getAuthToken } from "../test-helpers";
import { AUDIT_TOPIC, enqueueAuditEvent } from "../events/audit-events";
import { startOutboxRelay, stopOutboxRelay } from "../events/event-relay";
import { DopamsAuditWriter } from "../workflow-bridge/audit-writer";
import { dopamsSignoff } from "../ai-signoff";

let app: FastifyInstance;
let token: string;

beforeAll(async () => {
  app = await buildTestApp();
  if (DB_READY) token = await getAuthToken(app, "admin");
});

afterAll(async () => {
  await stopOutboxRelay();
  await app?.close();
});

const outboxRow = async (auditId: string) =>
  (await query(`SELECT topic, event_key, ordering_key, envelope FROM event_outbox WHERE topic = $1 AND event_key = $2`, [AUDIT_TOPIC, auditId])).rows[0];
const auditRows = async (auditId: string) => (await query(`SELECT 1 FROM audit_event WHERE audit_id = $1`, [auditId])).rows.length;

async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 3000): Promise<T | undefined> {
  for (let t = 0; t < ms; t += 50) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  return undefined;
}

describe("audit.event.v1 from the request audit logger", () => {
  it.skipIf(!DB_READY)("an audited request leaves its audit_event row and an audit.event.v1 outbox row keyed by audit_id", async () => {
    const requestId = `p404-${randomUUID()}`;
    const res = await app.inject({ method: "GET", url: "/api/v1/cases", headers: { authorization: `Bearer ${token}`, "x-request-id": requestId } });
    expect(res.statusCode).toBeLessThan(500);
    const audit = await waitFor(async () => (await query(`SELECT audit_id, actor_id FROM audit_event WHERE request_id = $1`, [requestId])).rows[0]);
    expect(audit, "audit_event row").toBeTruthy();
    const row = await waitFor(() => outboxRow(audit.audit_id));
    expect(row, "outbox row").toBeTruthy();
    expect(row.topic).toBe("audit.event.v1");
    expect(row.ordering_key).toBe(audit.audit_id);
    const env = validatePlatformEvent(AUDIT_TOPIC, row.envelope);
    expect(env.producer).toBe("dopams");
    expect(env.event_key).toBe(audit.audit_id);
    expect(env.correlation_id).toBe(requestId);
    expect(env.actor).toEqual({ sub: audit.actor_id, kind: "user" });
    expect(Object.keys(env.data).sort()).toEqual(["action", "audit_id", "outcome", "resource"]);
    expect(env.data).toMatchObject({ audit_id: audit.audit_id, action: "cases.read", outcome: "success", resource: { type: "cases" } });
  });
});

describe("same transaction as the audit row", () => {
  it.skipIf(!DB_READY)("workflow transition audit: rolled back together with the transition", async () => {
    const client = await pool.connect();
    const entityId = randomUUID();
    let auditId = "";
    try {
      await client.query("BEGIN");
      await new DopamsAuditWriter().writeTransitionEvent(
        { entityType: "dopams_case", entityId },
        "OPEN",
        "UNDER_INVESTIGATION",
        "START",
        { actorId: randomUUID(), actorType: "OFFICER", roles: [] },
        undefined,
        { client } as never,
      );
      auditId = (await client.query(`SELECT audit_id FROM audit_event WHERE entity_id = $1`, [entityId])).rows[0].audit_id;
      const inTx = (await client.query(`SELECT envelope FROM event_outbox WHERE topic = $1 AND event_key = $2`, [AUDIT_TOPIC, auditId])).rows[0];
      expect(inTx.envelope.data).toMatchObject({ audit_id: auditId, action: "dopams_case.state_changed", outcome: "success", resource: { type: "dopams_case", id: entityId } });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await auditRows(auditId)).toBe(0);
    expect(await outboxRow(auditId)).toBeUndefined();
  });

  it.skipIf(!DB_READY)("ai-signoff auditRaiseInTx: both rows inside the caller's transaction, neither after its ROLLBACK", async () => {
    const client = await pool.connect();
    const outputId = randomUUID();
    let auditId = "";
    try {
      await client.query("BEGIN");
      await dopamsSignoff.auditRaiseInTx({ outputId, outputType: "ESCALATION", subjectRef: "", requestedBy: "p404", requestId: `p404-${randomUUID()}` }, client);
      auditId = (await client.query(`SELECT audit_id FROM audit_event WHERE entity_id = $1 AND event_type = 'AI_OUTPUT_RAISE'`, [outputId])).rows[0].audit_id;
      const inTx = (await client.query(`SELECT 1 FROM event_outbox WHERE topic = $1 AND event_key = $2`, [AUDIT_TOPIC, auditId])).rows;
      expect(inTx).toHaveLength(1);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await auditRows(auditId)).toBe(0);
    expect(await outboxRow(auditId)).toBeUndefined();
  });

  it.skipIf(!DB_READY)("an enqueue failure rolls the audit row back too (one transaction)", async () => {
    const entityId = randomUUID();
    await expect(
      inAuditTransaction(pool, async (c) => {
        await c.query(`INSERT INTO audit_event (entity_type, entity_id, event_type, actor_type, actor_id) VALUES ('p404', $1, 'P404_PROBE', 'SYSTEM', $1)`, [entityId]);
        await enqueueAuditEvent(c, { auditId: "not valid for anything", action: "", outcome: "nope" as never, resourceType: "p404" });
      }),
    ).rejects.toThrow();
    expect((await query(`SELECT 1 FROM audit_event WHERE entity_id = $1`, [entityId])).rows).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("ai-signoff auditRaise (own transaction) commits both rows", async () => {
    const outputId = randomUUID();
    await dopamsSignoff.auditRaise({ outputId, outputType: "ESCALATION", subjectRef: "", requestedBy: "p404", requestId: "sla-scheduler" });
    const auditId = (await query(`SELECT audit_id FROM audit_event WHERE entity_id = $1 AND event_type = 'AI_OUTPUT_RAISE'`, [outputId])).rows[0].audit_id;
    const row = await outboxRow(auditId);
    expect(row.envelope.actor).toEqual({ sub: "p404", kind: "user" });
    expect(row.envelope.data).toMatchObject({ action: "ai_output.raise", resource: { type: "ai_output", id: outputId } });
  });
});

describe("POST /internal/outbox/sweep", () => {
  it.skipIf(!DB_READY)("401 without / with a bad OIDC bearer; 503 while the relay is disabled; 200 sweep once it runs", async () => {
    const sweepApp = await buildApp(false, {
      env: { ...process.env, INTERNAL_OIDC_AUDIENCE: "https://dopams.test/internal" },
      verifyToken: async (t, aud) => {
        if (t !== "good-token" || aud !== "https://dopams.test/internal") throw new Error("invalid");
        return { aud };
      },
    });
    try {
      expect((await sweepApp.inject({ method: "POST", url: "/internal/outbox/sweep" })).statusCode).toBe(401);
      expect((await sweepApp.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer bad" } })).statusCode).toBe(401);
      const off = await sweepApp.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer good-token" } });
      expect(off.statusCode).toBe(503);
      expect(off.json().error.code).toBe("RELAY_DISABLED");

      const transport = memoryTransport();
      startOutboxRelay({ pool, transport });
      const ok = await sweepApp.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer good-token" } });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json()).toEqual({ published: expect.any(Number), failed: 0 });
      // the relay's own first sweep may hold the per-schema lock; either way the pending audit events reach the transport
      expect(await waitFor(async () => transport.published.some((m) => m.topic === "audit.event.v1") || undefined)).toBe(true);
    } finally {
      await stopOutboxRelay();
      await sweepApp.close();
    }
  });
});
