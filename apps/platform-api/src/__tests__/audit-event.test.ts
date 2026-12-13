// ADR-006 D-P4-4: every platform.authorization_decision_evidence row enqueues one audit.event.v1 (producer
// identity-postings) in platform.event_outbox in the same transaction; POST /internal/outbox/sweep is OIDC-only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEventId, outboxDdl, OUTBOX_TRACE_CONTEXT_COLUMN, validatePlatformEvent } from "@puda/api-core";
import { adminDecisionEvidence } from "../auth/admin-routes";
import { appendEvidenceOn, createPgEvidenceStore } from "../auth/pg-evidence-store";
import { AUDIT_TOPIC, evidenceAuditInput } from "../events/audit-events";
import { handleOutboxSweep } from "../events/outbox-sweep";
import { cloneDb } from "./fr008-helpers";

let db: Awaited<ReturnType<typeof cloneDb>>;

beforeAll(async () => {
  db = await cloneDb("audit_event");
});
afterAll(async () => {
  await db?.drop();
});

function evidence(target: string, outcome: "allow" | "deny" = "allow") {
  return adminDecisionEvidence({
    action: "platform.admin.user:create",
    outcome,
    reason: outcome === "allow" ? "ALLOW" : "USER_MANAGE_PERMISSION_REQUIRED",
    path: "/api/v1/platform/admin/users",
    target,
    claims: { subject: { user_id: "u-admin-1" }, session_id: "s1", source_version: "v1" } as never,
    now: new Date("2026-12-02T04:30:00Z"),
    detail: JSON.stringify({ full_name: "Secret Person" }),
  });
}

async function outboxRows(eventKey: string) {
  const r = await db.pool.query(`SELECT topic, event_key, envelope FROM platform.event_outbox WHERE event_key = $1`, [eventKey]);
  return r.rows as Array<{ topic: string; event_key: string; envelope: Record<string, any> }>;
}
async function evidenceCount(decisionId: string) {
  const r = await db.pool.query(`SELECT count(*)::int AS n FROM platform.authorization_decision_evidence WHERE decision_id = $1`, [decisionId]);
  return r.rows[0].n as number;
}

describe("audit.event.v1 from the decision-evidence ledger (D-P4-4)", () => {
  it("migration 009 is exactly api-core outboxDdl('platform'), and 011 adds its D-P7-2 trace_context column", () => {
    // 009 is frozen (G-P7-002) at the P4 shape; D-P7-2 added one column line to outboxDdl and migration 011 adds it.
    const sql = readFileSync(join(__dirname, "../migrations/009_event_outbox.sql"), "utf8");
    const line = `\n${OUTBOX_TRACE_CONTEXT_COLUMN}\n`;
    const ddl = outboxDdl("platform");
    expect(ddl).toContain(line);
    expect(sql).toContain(ddl.replace(line, "\n").trim());
    const p7 = readFileSync(join(__dirname, "../migrations/011_outbox_trace_context.sql"), "utf8");
    expect(p7).toContain(`ALTER TABLE "platform".event_outbox ADD COLUMN IF NOT EXISTS ${OUTBOX_TRACE_CONTEXT_COLUMN.trim().replace(/ NULL,$/, "")};`);
  });

  it("an evidence append leaves the ledger row and one audit.event.v1 outbox row; a replay adds none", async () => {
    let kicks = 0;
    const store = createPgEvidenceStore(db.pool, { afterCommit: () => kicks++ });
    const e = evidence("11111111-2222-4333-8444-555555555555");
    await store.append(e);
    expect(await evidenceCount(e.decision_id)).toBe(1);
    const key = auditEventId("identity-postings", e.decision_id);
    const rows = await outboxRows(key);
    expect(rows).toHaveLength(1);
    expect(rows[0].topic).toBe(AUDIT_TOPIC);
    expect(rows[0].topic).toBe("audit.event.v1");
    const env = validatePlatformEvent("audit.event.v1", rows[0].envelope);
    expect(env.producer).toBe("identity-postings");
    expect(env.data).toEqual({
      audit_id: key,
      action: "platform.admin.user_create",
      outcome: "success",
      resource: { type: "platform_user", id: "11111111-2222-4333-8444-555555555555" },
      reason_code: "ALLOW",
    });
    expect(env.actor).toEqual({ sub: "u-admin-1", kind: "user" });
    expect(env.scope).toEqual({ tenant: "ap-police", nodes: ["ap"] });
    expect(JSON.stringify(env)).not.toContain("Secret Person");
    expect(kicks).toBe(1);

    await store.append(e);
    expect(await evidenceCount(e.decision_id)).toBe(1);
    expect(await outboxRows(key)).toHaveLength(1);
    expect(kicks).toBe(1);
  });

  it("a denial maps to outcome denied with its reason code", () => {
    const input = evidenceAuditInput(evidence("x", "deny"));
    expect(input.outcome).toBe("denied");
    expect(input.reasonCode).toBe("USER_MANAGE_PERMISSION_REQUIRED");
  });

  it("the ledger row and its audit.event.v1 roll back together", async () => {
    const e = evidence("99999999-2222-4333-8444-555555555555");
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      expect(await appendEvidenceOn(client, e)).toBe(true);
      const inTx = await client.query(`SELECT count(*)::int AS n FROM platform.event_outbox WHERE topic = 'audit.event.v1' AND event_key = $1`, [
        auditEventId("identity-postings", e.decision_id),
      ]);
      expect(inTx.rows[0].n).toBe(1);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await evidenceCount(e.decision_id)).toBe(0);
    expect(await outboxRows(auditEventId("identity-postings", e.decision_id))).toHaveLength(0);
  });
});

describe("POST /internal/outbox/sweep (OIDC)", () => {
  const verifyToken = async (token: string, audience: string) => {
    if (token !== "good" || audience !== "https://platform.example/internal") throw new Error("bad");
    return {};
  };
  const req = (auth?: string, path = "/internal/outbox/sweep") =>
    new Request(`http://platform-api${path}`, { method: "POST", headers: auth ? { authorization: auth } : {} });

  it("401 / 503 / 200, and null for any other route", async () => {
    const on = { audience: "https://platform.example/internal", verifyToken, sweep: async () => ({ published: 3, failed: 0 }) };
    expect((await handleOutboxSweep(req(), on))?.status).toBe(401);
    expect((await handleOutboxSweep(req("Bearer bad"), on))?.status).toBe(401);
    expect((await handleOutboxSweep(req("Bearer good"), { ...on, audience: null }))?.status).toBe(401);
    const ok = await handleOutboxSweep(req("Bearer good"), on);
    expect(ok?.status).toBe(200);
    expect(await ok?.json()).toEqual({ published: 3, failed: 0 });
    expect((await handleOutboxSweep(req("Bearer good"), { ...on, sweep: async () => null }))?.status).toBe(503);
    expect(await handleOutboxSweep(req("Bearer good", "/api/v1/platform/apps"), on)).toBeNull();
  });
});
