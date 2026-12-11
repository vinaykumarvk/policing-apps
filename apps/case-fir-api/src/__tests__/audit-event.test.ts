// ADR-006 D-P4-4: every case_fir.audit_event row is written with one audit.event.v1 (platform envelope) in
// case_fir.event_outbox, in the same transaction — committed together, rolled back together; the relay publishes it.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { auditEventId, createOutboxRelay, memoryTransport, validatePlatformEvent } from "@puda/api-core";
import { writeAuditEvent } from "../audit";
import { resetConnectorCursor } from "../../scripts/reset-connector-cursor";
import { newPool, resetCaseFir } from "./helpers";

const pool = newPool();

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await resetCaseFir(pool);
});

async function outboxRows() {
  return (
    await pool.query<{ topic: string; event_key: string; ordering_key: string; envelope: Record<string, any> }>(
      "SELECT topic, event_key, ordering_key, envelope FROM case_fir.event_outbox WHERE topic = 'audit.event.v1' ORDER BY id",
    )
  ).rows;
}

describe("case-fir audit.event.v1 (D-P4-4)", () => {
  it("an audit row and its audit.event.v1 commit together; data carries ids and classification only", async () => {
    const c = await pool.connect();
    let auditId: string;
    try {
      await c.query("BEGIN");
      auditId = await writeAuditEvent(c, {
        actorUserId: "admin-test",
        action: "connector.cursor.reset",
        resource: "connector:cctns",
        outcome: "ALLOWED",
        detail: { to: "5", mode: "simulator", previous: null },
      });
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const audit = (await pool.query("SELECT audit_id FROM case_fir.audit_event")).rows;
    expect(audit.map((r) => String(r.audit_id))).toEqual([auditId]);
    const rows = await outboxRows();
    expect(rows).toHaveLength(1);
    const env = rows[0].envelope;
    expect(validatePlatformEvent("audit.event.v1", env)).toBeTruthy();
    expect(rows[0].event_key).toBe(auditEventId("case-fir", auditId));
    expect(rows[0].ordering_key).toBe(rows[0].event_key);
    expect(env.producer).toBe("case-fir");
    expect(env.actor).toEqual({ sub: "admin-test", kind: "user" });
    expect(env.scope).toEqual({ tenant: "ap-police", nodes: ["ap"] });
    expect(env.data).toEqual({
      audit_id: auditEventId("case-fir", auditId),
      action: "connector.cursor.reset",
      outcome: "success",
      resource: { type: "connector", id: "cctns" },
    });
    expect(JSON.stringify(env)).not.toContain("simulator");
  });

  it("a rolled-back transaction leaves neither the audit row nor the outbox row", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await writeAuditEvent(c, { actorUserId: "admin-test", action: "connector.cursor.reset", resource: "connector:cctns", outcome: "ALLOWED" });
      expect((await c.query("SELECT count(*)::int AS n FROM case_fir.event_outbox WHERE topic = 'audit.event.v1'")).rows[0].n).toBe(1);
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM case_fir.audit_event")).rows[0].n).toBe(0);
    expect(await outboxRows()).toHaveLength(0);
  });

  it("the operator cursor reset emits exactly one audit.event.v1, which the relay publishes", async () => {
    await resetConnectorCursor(pool, { connector: "cctns", to: "7", mode: "simulator", actor: "ops-1" });
    const rows = await outboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].envelope.data.action).toBe("connector.cursor.reset");
    const transport = memoryTransport();
    const relay = createOutboxRelay({ pool, transport, schema: "case_fir" });
    expect(await relay.sweep()).toEqual({ published: 1, failed: 0 });
    expect(transport.published.map((m) => [m.topic, m.key])).toEqual([["audit.event.v1", rows[0].event_key]]);
    expect((await pool.query("SELECT count(*)::int AS n FROM case_fir.event_outbox WHERE published_at IS NULL")).rows[0].n).toBe(0);
  });
});
