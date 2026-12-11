/**
 * ADR-006 D-P4-3 (P4-03): forensic.finding.v1 replaces the dopams-sync HTTP push.
 * - a finding entering CONFIRMED / REVIEWED enqueues exactly one forensic.finding.v1 in public.event_outbox, in the
 *   transition's own transaction (event_key <finding_id>:<row_version>, severity lower-cased, no free text);
 * - every other transition enqueues nothing;
 * - POST /api/v1/dopams-sync/:caseId re-enqueues idempotently and its dopams_sync_event status follows the outbox
 *   (QUEUED until the relay has published every event, then SENT).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOutboxRelay, memoryTransport } from "@puda/api-core";
import { GOOD_BASIS, inject } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { getClient, pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { ForensicStorageAdapter } from "../workflow-bridge/storage-adapter";
import { FINDING_TOPIC, FORENSIC_EVENT_SCHEMA, eventSeverity, eventConfidence, evidenceIds } from "../services/finding-events";
import { json, newCase, newFinding, setupFr012, type Fr012Ctx } from "./fr012-helpers";

let ctx: Fr012Ctx;
let caseId: string;

beforeAll(async () => {
  if (!DB_READY) return;
  ctx = await setupFr012();
  caseId = await newCase(ctx.gntUnit.unitId);
  await query(`UPDATE forensic_case SET dopams_case_ref = $2 WHERE case_id = $1`, [caseId, "DOP-CASE-2026-000117"]);
}, 60_000);

afterAll(async () => {
  await ctx?.app.close();
  vi.unstubAllEnvs();
});

interface OutboxRow {
  id: string;
  event_key: string;
  ordering_key: string;
  envelope: Record<string, any>;
  published_at: string | null;
}

async function outboxRows(findingId: string): Promise<OutboxRow[]> {
  return (
    await query(
      `SELECT id, event_key, ordering_key, envelope, published_at FROM event_outbox WHERE topic = $1 AND ordering_key = $2 ORDER BY id`,
      [FINDING_TOPIC, findingId],
    )
  ).rows;
}

const transition = (id: string, body: Record<string, unknown>) =>
  inject(ctx.app, ctx.supA.token, "POST", `/api/v1/findings/${id}/transition`, body);

describe("forensic.finding.v1 payload mapping", () => {
  it("severity is lower-cased into the catalogue enum; confidence stays in [0,1]; evidence ids are uuids only", () => {
    expect(eventSeverity("HIGH")).toBe("high");
    expect(eventSeverity("Critical")).toBe("critical");
    expect(eventSeverity("INFO")).toBe("low");
    expect(eventSeverity(null)).toBe("medium");
    expect(eventConfidence("0.9000")).toBe(0.9);
    expect(eventConfidence(7)).toBeNull();
    expect(eventConfidence(null)).toBeNull();
    expect(evidenceIds(["9d3c1c52-1111-4222-8333-000000000010", "not-a-uuid", { evidence_id: "9D3C1C52-1111-4222-8333-000000000011" }])).toEqual([
      "9d3c1c52-1111-4222-8333-000000000010",
      "9d3c1c52-1111-4222-8333-000000000011",
    ]);
  });
});

describe("forensic.finding.v1 on the finding review transition (D-P4-3)", () => {
  it.skipIf(!DB_READY)("CONFIRM_UNREV (CONCUR) enqueues one forensic.finding.v1 with event_key <finding_id>:<row_version>, no free text", async () => {
    const id = await newFinding(caseId, "CONTACT_LINK");
    await query(`UPDATE ai_finding SET severity = 'HIGH', title = 'Secret title 9876543210', description = 'free text with a phone 9876543210' WHERE finding_id = $1`, [id]);
    expect(await outboxRows(id)).toHaveLength(0);

    const res = await transition(id, { transitionId: "CONFIRM_UNREV", decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    const f = (await query(`SELECT state_id, row_version FROM ai_finding WHERE finding_id = $1`, [id])).rows[0];
    expect(f.state_id).toBe("CONFIRMED");

    const rows = await outboxRows(id);
    expect(rows).toHaveLength(1);
    const env = rows[0].envelope;
    expect(rows[0].event_key).toBe(`${id}:${f.row_version}`);
    expect(env).toMatchObject({
      schema: FINDING_TOPIC,
      producer: "forensic",
      event_key: `${id}:${f.row_version}`,
      actor: { sub: "forensic", kind: "service" },
      scope: { tenant: "ap-police", nodes: [ctx.gntUnit.path] },
      data: {
        finding_id: id,
        case_id: caseId,
        dopams_case_ref: "DOP-CASE-2026-000117",
        finding_type: "CONTACT_LINK",
        severity: "high",
        confidence: 0.9,
        state: "CONFIRMED",
      },
    });
    const text = JSON.stringify(env);
    expect(text).not.toContain("Secret title");
    expect(text).not.toContain("9876543210");
    const allowed = ["finding_id", "case_id", "case_number", "dopams_case_ref", "finding_type", "severity", "confidence", "state", "evidence_ids"];
    for (const k of Object.keys(env.data)) expect(allowed).toContain(k);
  });

  it.skipIf(!DB_READY)("MARK_REVIEW, REJECT_FP_*, ESCALATE_* and ESCALATE_CONFIRM enqueue nothing", async () => {
    const nr = await newFinding(caseId);
    expect((await transition(nr, { transitionId: "MARK_REVIEW" })).statusCode).toBe(200);
    expect(await outboxRows(nr)).toHaveLength(0);
    const fp = await transition(nr, { transitionId: "REJECT_FP_REVIEW", decision: "REJECT", basis: GOOD_BASIS });
    expect(fp.statusCode, fp.body).toBe(200);
    expect(await outboxRows(nr)).toHaveLength(0);

    const es = await newFinding(caseId, "PERSON_LINK");
    const r = await transition(es, { transitionId: "ESCALATE_UNREV", decision: "CONCUR", basis: GOOD_BASIS });
    expect(r.statusCode, r.body).toBe(200);
    expect(await outboxRows(es)).toHaveLength(0);

    const cf = await newFinding(caseId);
    expect((await transition(cf, { transitionId: "CONFIRM_UNREV", decision: "CONCUR", basis: GOOD_BASIS })).statusCode).toBe(200);
    expect(await outboxRows(cf)).toHaveLength(1);
    const esc = await transition(cf, { transitionId: "ESCALATE_CONFIRM", decision: "CONCUR", basis: GOOD_BASIS });
    expect(esc.statusCode, esc.body).toBe(200);
    expect((await query(`SELECT state_id FROM ai_finding WHERE finding_id = $1`, [cf])).rows[0].state_id).toBe("ESCALATED");
    expect(await outboxRows(cf)).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("the enqueue shares the transition's transaction: REVIEWED rolled back → no event; committed → one event", async () => {
    const id = await newFinding(caseId);
    const adapter = new ForensicStorageAdapter();
    const ref = { entityId: id, entityType: "forensic_finding" };
    const c1 = await getClient();
    try {
      await c1.query("BEGIN");
      await adapter.updateEntityState(ref, "REVIEWED", 2, { client: c1 });
      expect((await c1.query(`SELECT count(*)::int AS n FROM event_outbox WHERE topic = $1 AND ordering_key = $2`, [FINDING_TOPIC, id])).rows[0].n).toBe(1);
      await c1.query("ROLLBACK");
    } finally {
      c1.release();
    }
    expect(await outboxRows(id)).toHaveLength(0);
    expect((await query(`SELECT state_id FROM ai_finding WHERE finding_id = $1`, [id])).rows[0].state_id).toBe("UNREVIEWED");

    const c2 = await getClient();
    try {
      await c2.query("BEGIN");
      await adapter.updateEntityState(ref, "REVIEWED", 2, { client: c2 });
      await c2.query("COMMIT");
    } finally {
      c2.release();
    }
    const rows = await outboxRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_key).toBe(`${id}:2`);
    expect(rows[0].envelope.data).toMatchObject({ state: "REVIEWED", severity: "medium" });
  });
});

describe("POST /api/v1/dopams-sync/:caseId over the outbox (D-P4-3)", () => {
  it.skipIf(!DB_READY)("re-enqueues idempotently; status QUEUED until the relay publishes, then SENT", async () => {
    const syncCase = await newCase(ctx.gntUnit.unitId);
    const id = await newFinding(syncCase);
    expect((await transition(id, { transitionId: "CONFIRM_UNREV", decision: "CONCUR", basis: GOOD_BASIS })).statusCode).toBe(200);
    expect(await outboxRows(id)).toHaveLength(1);

    const s1 = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/dopams-sync/${syncCase}`);
    expect(s1.statusCode, s1.body).toBe(200);
    expect(json(s1).sync).toMatchObject({ status: "QUEUED", events: 1, queued: 0 });
    const s2 = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/dopams-sync/${syncCase}`);
    expect(json(s2).sync).toMatchObject({ status: "QUEUED", events: 1, queued: 0 });
    expect(await outboxRows(id)).toHaveLength(1);
    const ev = (await query(`SELECT status, payload_jsonb FROM dopams_sync_event WHERE sync_event_id = $1`, [json(s1).sync.syncEventId])).rows[0];
    expect(ev.status).toBe("QUEUED");
    expect(JSON.stringify(ev.payload_jsonb)).not.toContain("P12 finding"); // no titles / descriptions in the record

    // retry of a QUEUED sync re-enqueues (nothing new) and kicks the relay
    const rt = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/dopams-sync/${json(s1).sync.syncEventId}/retry`);
    expect(rt.statusCode, rt.body).toBe(200);
    expect(json(rt).sync).toMatchObject({ status: "QUEUED", queued: 0 });

    const transport = memoryTransport();
    const relay = createOutboxRelay({ pool, transport, schema: FORENSIC_EVENT_SCHEMA, batchSize: 1000 });
    for (let i = 0; i < 20 && (await outboxRows(id))[0].published_at === null; i++) await relay.sweep();
    expect((await outboxRows(id))[0].published_at).not.toBeNull();
    const published = transport.published.filter((m) => m.topic === FINDING_TOPIC && m.key === id);
    expect(published).toHaveLength(1);
    expect(published[0].headers).toMatchObject({ schema: FINDING_TOPIC, producer: "forensic" });

    const list = await inject(ctx.app, ctx.supA.token, "GET", `/api/v1/dopams-sync?case_id=${syncCase}`);
    expect(list.statusCode).toBe(200);
    expect(json(list).events.map((e: { status: string }) => e.status)).toEqual(["SENT", "SENT"]);

    // a SENT sync is not retryable; a case without publishable findings syncs straight to SENT
    const nr = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/dopams-sync/${json(s1).sync.syncEventId}/retry`);
    expect(nr.statusCode).toBe(400);
    const empty = await newCase(ctx.gntUnit.unitId);
    const s3 = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/dopams-sync/${empty}`);
    expect(json(s3).sync).toMatchObject({ status: "SENT", events: 0 });
  });
});
