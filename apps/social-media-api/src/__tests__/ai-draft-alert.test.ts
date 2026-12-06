// PPB-005 / AM-PPB005 (operator decision 2026-12-06 "Draft alert, needs sign-off"; LLD FR-012-legacy §12 AM-PPB005).
// An alert auto-created from a classification that is not REVIEWED is an AI DRAFT: every action is refused with 409
// AI_GATE_SIGNOFF_REQUIRED (API and database) until the classification is signed off through signOffAndApply; CONCUR
// makes it a normal alert, REJECT dismisses it with the basis. Alerts from REVIEWED classifications behave as before.
// Migration 072 is checked on pre-existing rows inside a rolled-back transaction.
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../services/classifier", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../services/classifier")>();
  return { ...orig, classifyContentWithLlm: vi.fn(), classifyEntity: vi.fn() };
});

import { classifyContentWithLlm, classifyEntity } from "../services/classifier";
import { ingestItems } from "../connectors/ingestion-pipeline";
import { pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { GOOD_BASIS, body, createLocalUser, delegationToken, gateRows, GUNTUR_DIST_ID, inject, posting, row, smEnv, ssoSession, type SmEnv } from "./helpers/sm-signoff";

const REFUSAL = "AI_GATE_SIGNOFF_REQUIRED";
const OTHER_BASIS = "Checked the post against the source page and found the flag unsupported by content";

let env: SmEnv;
/** SUPERVISOR with a state-level posting: ingestion classifications (content_item, no unit) sit at the state node 'ap'. */
let stateSigner: { userId: string; username: string; session: string };
/** the same officer through the federated queue (platform delegation token → API-SIGN-003 / API-SIGN-006) */
let stateDlg: string;
let connectorId: string | null = null;

const signoffUrl = (cid: string) => `/api/v1/ai-outputs/subjects/${encodeURIComponent(`classification_result:${cid}`)}/signoff`;
const draftSignoffUrl = (alertId: string) => `/api/v1/alerts/${alertId}/ai-draft/signoff`;

beforeAll(async () => {
  if (!DB_READY) return;
  env = await smEnv();
  const u = await createLocalUser(query, { prefix: "ppb005-dgp", roleKeys: ["SUPERVISOR"], unitId: GUNTUR_DIST_ID });
  stateSigner = {
    ...u,
    session: await ssoSession(env.app, env.pair, { appId: "social-media", cookieName: "sm_auth", username: u.username, postings: [posting("ap", 6, "DGP", "Director General of Police")] }),
  };
  stateDlg = await delegationToken(env.pair, { aud: "social-media", username: u.username, postings: [posting("ap", 6, "DGP", "Director General of Police")] });
  connectorId = (await query(`SELECT connector_id FROM source_connector LIMIT 1`)).rows[0]?.connector_id ?? null;
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.mocked(classifyContentWithLlm).mockReset();
  vi.mocked(classifyEntity).mockReset();
});

/** Ingest one post whose (mocked) classification has `riskScore` — the real ingestion pipeline does the rest. */
async function ingestOne(riskScore: number): Promise<{ contentId: string; alertId: string; classificationId: string }> {
  vi.mocked(classifyContentWithLlm).mockResolvedValue({ category: "DRUG_TRAFFICKING", riskScore, factors: [], llmUsed: false } as never);
  const postId = `ppb005-${randomUUID()}`;
  const res = await ingestItems(
    [{ platformPostId: postId, platform: "twitter", authorHandle: null, authorName: null, contentText: "ppb005 test post", contentUrl: `https://x.example/${postId}`, language: "en", publishedAt: new Date(), metadata: {} }],
    connectorId as string,
  );
  expect(res.alertsCreated).toBe(1);
  const c = await query(`SELECT content_id FROM content_item WHERE platform_post_id = $1`, [postId]);
  const contentId = c.rows[0].content_id as string;
  const a = await query(`SELECT alert_id, source_classification_id FROM sm_alert WHERE content_id = $1`, [contentId]);
  return { contentId, alertId: a.rows[0].alert_id, classificationId: a.rows[0].source_classification_id };
}

/** A content item + classification (given review status) + the alert POST /classify creates for it. */
async function classifyRouteAlert(reviewStatus: "AUTO_ACCEPTED" | "REVIEWED"): Promise<{ contentId: string; alertId: string; classificationId: string; status: number }> {
  const ci = await query(
    `INSERT INTO content_item (platform, platform_post_id, content_text, content_url) VALUES ('twitter', $1, 'ppb005 classify', 'https://x.example/c') RETURNING content_id`,
    [`ppb005-c-${randomUUID()}`],
  );
  const contentId = ci.rows[0].content_id as string;
  const cr = await query(
    `INSERT INTO classification_result (entity_type, entity_id, category, risk_score, classified_by_llm, review_status)
     VALUES ('content_item', $1, 'DRUG_TRAFFICKING', 82, TRUE, 'AUTO_ACCEPTED') RETURNING *`,
    [contentId],
  );
  let cls = cr.rows[0];
  if (reviewStatus === "REVIEWED") {
    // REVIEWED only through the sign-off path (the gate refuses a plain UPDATE)
    const s = await inject(env.app, stateDlg, "POST", signoffUrl(cls.classification_id), { decision: "CONCUR", basis: GOOD_BASIS });
    expect(s.statusCode, s.body).toBe(200);
    cls = await row("classification_result", "classification_id", cls.classification_id);
  }
  vi.mocked(classifyEntity).mockResolvedValue(cls);
  const res = await inject(env.app, env.signer.session, "POST", `/api/v1/classify/content_item/${contentId}`, {});
  const a = await query(`SELECT alert_id FROM sm_alert WHERE content_id = $1`, [contentId]);
  return { contentId, alertId: a.rows[0]?.alert_id, classificationId: cls.classification_id, status: res.statusCode };
}

function expectRefusal(res: { statusCode: number; body: string }, classificationId: string) {
  expect(res.statusCode, res.body).toBe(409);
  const b = body(res);
  expect(b.error).toBe(REFUSAL);
  expect(b.aiDraft).toMatchObject({ classificationId, subjectRef: `classification_result:${classificationId}` });
}

async function dbError(sql: string, params: unknown[]): Promise<string> {
  try {
    await query(sql, params);
    return "no error";
  } catch (e) {
    return String((e as Error).message);
  }
}


describe("AM-PPB005: an AUTO_ACCEPTED classification creates a DRAFT alert", () => {
  it.skipIf(!DB_READY)("ingestion (score ≥ threshold, AUTO_ACCEPTED) → draft alert linked to its classification + a pending RISK_FLAG output", async () => {
    const { alertId, classificationId } = await ingestOne(82);
    const a = await row("sm_alert", "alert_id", alertId);
    expect(a).toMatchObject({ is_ai_draft: true, state_id: "NEW", ai_draft_resolution: null, source_classification_id: classificationId });
    const c = await row("classification_result", "classification_id", classificationId);
    expect(c.review_status).toBe("AUTO_ACCEPTED");
    const g = await gateRows(query, `classification_result:${classificationId}`);
    expect(g.outputs).toEqual([expect.objectContaining({ output_id: c.ai_output_id, output_type: "RISK_FLAG", status: "PENDING_REVIEW", requested_by: "system:social-media:ingestion" })]);
  });

  it.skipIf(!DB_READY)("ingestion NEEDS_REVIEW band (threshold ≤ score < confidence) → also a draft (not REVIEWED)", async () => {
    const { alertId, classificationId } = await ingestOne(45);
    expect((await row("classification_result", "classification_id", classificationId)).review_status).toBe("NEEDS_REVIEW");
    expect((await row("sm_alert", "alert_id", alertId)).is_ai_draft).toBe(true);
  });

  it.skipIf(!DB_READY)("POST /classify/content_item/:id on an AUTO_ACCEPTED classification → draft alert (requested_by system:social-media:classify)", async () => {
    const { alertId, classificationId, status } = await classifyRouteAlert("AUTO_ACCEPTED");
    expect(status).toBe(200);
    expect(await row("sm_alert", "alert_id", alertId)).toMatchObject({ is_ai_draft: true, source_classification_id: classificationId });
    const g = await gateRows(query, `classification_result:${classificationId}`);
    expect(g.outputs[0]).toMatchObject({ status: "PENDING_REVIEW", requested_by: "system:social-media:classify" });
  });

  it.skipIf(!DB_READY)("database: an INSERT linked to an unreviewed classification is forced to draft even if the caller says otherwise", async () => {
    const { classificationId, contentId } = await classifyRouteAlert("AUTO_ACCEPTED");
    const r = await query(
      `INSERT INTO sm_alert (alert_type, title, content_id, source_classification_id, is_ai_draft) VALUES ('AUTO_DETECTED', 'ppb005 forced', $1, $2, false) RETURNING is_ai_draft`,
      [contentId, classificationId],
    );
    expect(r.rows[0].is_ai_draft).toBe(true);
  });
});

describe("AM-PPB005: every action on a draft is refused (409 AI_GATE_SIGNOFF_REQUIRED) and nothing changes", () => {
  let alertId: string;
  let classificationId: string;
  beforeAll(async () => {
    if (!DB_READY) return;
    ({ alertId, classificationId } = await ingestOne(90));
  });

  const cases: Array<[string, string, (id: string) => string, (id: string) => unknown, "signer" | "analyst"]> = [
    ["ACKNOWLEDGE / assign", "POST", (id) => `/api/v1/alerts/${id}/actions`, () => ({ actionType: "ACKNOWLEDGE" }), "signer"],
    ["ESCALATE action", "POST", (id) => `/api/v1/alerts/${id}/actions`, () => ({ actionType: "ESCALATE" }), "signer"],
    ["SHARE (notify)", "POST", (id) => `/api/v1/alerts/${id}/actions`, () => ({ actionType: "SHARE", sharedWith: "district-control-room" }), "signer"],
    ["DISMISS action", "POST", (id) => `/api/v1/alerts/${id}/actions`, () => ({ actionType: "DISMISS" }), "signer"],
    ["workflow transition", "POST", (id) => `/api/v1/alerts/${id}/transition`, () => ({ transitionId: "ACKNOWLEDGE" }), "signer"],
    ["officer escalation transition", "POST", (id) => `/api/v1/alerts/${id}/transition`, () => ({ transitionId: "ESCALATE_CR" }), "signer"],
    ["AUTO_ESCALATE sign-off", "POST", (id) => `/api/v1/alerts/${id}/transition`, () => ({ transitionId: "AUTO_ESCALATE", decision: "CONCUR", basis: GOOD_BASIS }), "signer"],
    ["escalation request", "POST", (id) => `/api/v1/alerts/${id}/escalate`, () => ({ reason: "needs the district" }), "signer"],
    ["escalation approve", "POST", (id) => `/api/v1/alerts/${id}/escalation/approve`, () => ({ decision: "CONCUR", basis: GOOD_BASIS }), "signer"],
    ["escalation reject", "POST", (id) => `/api/v1/alerts/${id}/escalation/reject`, () => ({ decision: "REJECT", basis: GOOD_BASIS }), "signer"],
    ["convert to case", "POST", (id) => `/api/v1/alerts/${id}/convert-to-case`, () => ({}), "signer"],
    ["create case from alert", "POST", () => `/api/v1/cases`, (id) => ({ title: "ppb005 case", alertId: id }), "signer"],
    ["export", "POST", (id) => `/api/v1/alerts/${id}/export`, () => ({}), "signer"],
    ["false positive (close)", "POST", (id) => `/api/v1/alerts/${id}/false-positive`, () => ({ reason: "not relevant" }), "signer"],
    ["platform request", "POST", () => `/api/v1/platform-cooperation/requests`, (id) => ({ platform: "twitter", requestType: "TAKEDOWN", alertId: id }), "signer"],
  ];

  for (const [name, method, url, payload, who] of cases) {
    it.skipIf(!DB_READY)(`${name} → 409 ${REFUSAL}`, async () => {
      const before = await row("sm_alert", "alert_id", alertId);
      const res = await inject(env.app, env[who].session, method, url(alertId), payload(alertId));
      expectRefusal(res, classificationId);
      const after = await row("sm_alert", "alert_id", alertId);
      expect(after).toMatchObject({ is_ai_draft: true, state_id: before.state_id, assigned_to: before.assigned_to, pending_approval: before.pending_approval, escalation_level: before.escalation_level, priority: before.priority });
    });
  }

  it.skipIf(!DB_READY)("no case, share or platform request row was written; GET /transitions offers nothing", async () => {
    expect((await query(`SELECT 1 FROM case_record WHERE source_alert_id = $1`, [alertId])).rows).toHaveLength(0);
    expect((await query(`SELECT 1 FROM alert_share WHERE alert_id = $1`, [alertId])).rows).toHaveLength(0);
    expect((await query(`SELECT 1 FROM platform_preservation_request WHERE alert_id = $1`, [alertId])).rows).toHaveLength(0);
    const t = await inject(env.app, env.signer.session, "GET", `/api/v1/alerts/${alertId}/transitions`);
    expect(t.statusCode).toBe(200);
    expect(body(t)).toMatchObject({ transitions: [], aiDraft: true });
  });

  it.skipIf(!DB_READY)("database refuses the same actions behind the API (P0001 AI_GATE_SIGNOFF_REQUIRED)", async () => {
    expect(await dbError(`UPDATE sm_alert SET state_id = 'IN_REVIEW' WHERE alert_id = $1`, [alertId])).toMatch(/^AI_GATE_SIGNOFF_REQUIRED/);
    expect(await dbError(`UPDATE sm_alert SET assigned_to = $2 WHERE alert_id = $1`, [alertId, env.signer.userId])).toMatch(/^AI_GATE_SIGNOFF_REQUIRED/);
    expect(await dbError(`UPDATE sm_alert SET state_id = 'DISMISSED', ai_draft_resolution = 'REJECTED' WHERE alert_id = $1`, [alertId])).toMatch(/^AI_GATE_SIGNOFF_REQUIRED/);
    expect(await dbError(`UPDATE sm_alert SET is_ai_draft = false WHERE alert_id = $1`, [alertId])).toMatch(/^AI_GATE_SIGNOFF_REQUIRED/);
    expect(await dbError(`UPDATE sm_alert SET source_classification_id = NULL WHERE alert_id = $1`, [alertId])).toMatch(/^AI_GATE_SIGNOFF_REQUIRED/);
    expect(await dbError(`INSERT INTO case_record (title, source_alert_id) VALUES ('ppb005', $1)`, [alertId])).toMatch(/^AI_GATE_SIGNOFF_REQUIRED/);
    expect(await dbError(`INSERT INTO alert_share (alert_id, shared_with, share_type, shared_by) VALUES ($1, 'x', 'INTERNAL', $2)`, [alertId, env.signer.userId])).toMatch(/^AI_GATE_SIGNOFF_REQUIRED/);
    // a harmless non-action column (re-scoring the priority) is still allowed
    expect(await dbError(`UPDATE sm_alert SET priority = 'HIGH' WHERE alert_id = $1`, [alertId])).toBe("no error");
  });
});

describe("AM-PPB005: sign-off makes the draft actionable; rejection dismisses it", () => {
  it.skipIf(!DB_READY)("CONCUR on the classification (API-SIGN-003 by the raised outputId) → REVIEWED, alert promoted, actions work", async () => {
    const { alertId, classificationId } = await ingestOne(88);
    const outputId = (await row("classification_result", "classification_id", classificationId)).ai_output_id;
    const s = await inject(env.app, stateDlg, "POST", `/api/v1/ai-outputs/${outputId}/signoff`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(s.statusCode, s.body).toBe(201);
    expect(body(s).outputStatus).toBe("SIGNED_CONCUR");
    expect((await row("classification_result", "classification_id", classificationId)).review_status).toBe("REVIEWED");
    expect(await row("sm_alert", "alert_id", alertId)).toMatchObject({ is_ai_draft: false, ai_draft_resolution: "SIGNED_OFF", ai_draft_resolved_by: stateSigner.userId, state_id: "NEW" });
    const audit = await query(`SELECT event_type FROM audit_log WHERE entity_type = 'sm_alert' AND entity_id = $1 AND event_type = 'AI_DRAFT_SIGNED_OFF'`, [alertId]);
    expect(audit.rows).toHaveLength(1);
    // now a normal alert
    const ack = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/actions`, { actionType: "ACKNOWLEDGE" });
    expect(ack.statusCode, ack.body).toBe(200);
    expect((await row("sm_alert", "alert_id", alertId)).state_id).toBe("ACKNOWLEDGED");
    const exp = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/export`, {});
    expect(exp.statusCode, exp.body).toBe(200);
  });

  it.skipIf(!DB_READY)("CONCUR by subjectRef (API-SIGN-006) on a pre-existing unlinked draft → lazy raise + promotion in one transaction", async () => {
    const { alertId, classificationId } = await ingestOne(75);
    // a draft whose classification was never raised (as the migration backfill leaves pre-existing rows)
    const ci = await query(`INSERT INTO content_item (platform, platform_post_id, content_text) VALUES ('twitter', $1, 'ppb005 legacy') RETURNING content_id`, [`ppb005-l-${randomUUID()}`]);
    const cr = await query(
      `INSERT INTO classification_result (entity_type, entity_id, category, risk_score, classified_by_llm, review_status) VALUES ('content_item', $1, 'X', 70, TRUE, 'AUTO_ACCEPTED') RETURNING classification_id`,
      [ci.rows[0].content_id],
    );
    const legacyCid = cr.rows[0].classification_id;
    const la = await query(`INSERT INTO sm_alert (alert_type, title, content_id, source_classification_id) VALUES ('AUTO_DETECTED', 'ppb005 legacy', $1, $2) RETURNING alert_id, is_ai_draft`, [ci.rows[0].content_id, legacyCid]);
    expect(la.rows[0].is_ai_draft).toBe(true);
    const s = await inject(env.app, stateDlg, "POST", signoffUrl(legacyCid), { decision: "CONCUR", basis: GOOD_BASIS });
    expect(s.statusCode, s.body).toBe(200);
    expect(await row("sm_alert", "alert_id", la.rows[0].alert_id)).toMatchObject({ is_ai_draft: false, ai_draft_resolution: "SIGNED_OFF" });
    // the other draft is untouched by this sign-off
    expect((await row("sm_alert", "alert_id", alertId)).is_ai_draft).toBe(true);
    expect(classificationId).not.toBe(legacyCid);
  });

  it.skipIf(!DB_READY)("CONCUR through the alert's own wrapper (API-LEG-012, officer session) → promoted; a second sign-off → 409 AI_SIGNOFF_NOT_PENDING", async () => {
    const { alertId, classificationId } = await ingestOne(86);
    const s = await inject(env.app, stateSigner.session, "POST", draftSignoffUrl(alertId), { decision: "CONCUR", basis: GOOD_BASIS });
    expect(s.statusCode, s.body).toBe(200);
    expect(await row("sm_alert", "alert_id", alertId)).toMatchObject({ is_ai_draft: false, ai_draft_resolution: "SIGNED_OFF" });
    expect((await row("classification_result", "classification_id", classificationId)).review_status).toBe("REVIEWED");
    const again = await inject(env.app, stateSigner.session, "POST", draftSignoffUrl(alertId), { decision: "CONCUR", basis: GOOD_BASIS });
    expect(again.statusCode).toBe(409);
    expect(body(again).error).toBe("AI_SIGNOFF_NOT_PENDING");
  });

  it.skipIf(!DB_READY)("the gate still judges the signer: a district officer cannot sign a state-node classification; MODIFY is refused; the draft stays", async () => {
    const { alertId } = await ingestOne(84);
    const oos = await inject(env.app, env.signer.session, "POST", draftSignoffUrl(alertId), { decision: "CONCUR", basis: GOOD_BASIS });
    expect(oos.statusCode, oos.body).toBe(403);
    const mod = await inject(env.app, stateSigner.session, "POST", draftSignoffUrl(alertId), { decision: "MODIFY", basis: GOOD_BASIS, modifiedPayload: { category: "X" } });
    expect(mod.statusCode, mod.body).toBe(422);
    expect(body(mod).error).toBe("AI_SIGNOFF_MODIFY_NOT_ALLOWED");
    expect(await row("sm_alert", "alert_id", alertId)).toMatchObject({ is_ai_draft: true, ai_draft_resolution: null });
  });

  it.skipIf(!DB_READY)("REJECT → alert DISMISSED with the basis as the reason; stays closed (API and DB)", async () => {
    const { alertId, classificationId } = await ingestOne(91);
    const s = await inject(env.app, stateSigner.session, "POST", draftSignoffUrl(alertId), { decision: "REJECT", basis: OTHER_BASIS });
    expect(s.statusCode, s.body).toBe(200);
    expect(body(s).legacyState).toMatchObject({ dismissedAlertIds: [alertId] });
    expect(await row("sm_alert", "alert_id", alertId)).toMatchObject({
      is_ai_draft: true,
      state_id: "DISMISSED",
      ai_draft_resolution: "REJECTED",
      ai_draft_resolution_reason: OTHER_BASIS,
      ai_draft_resolved_by: stateSigner.userId,
    });
    expect((await row("classification_result", "classification_id", classificationId)).review_status).toBe("AUTO_ACCEPTED");
    const g = await gateRows(query, `classification_result:${classificationId}`);
    expect(g.outputs.map((o: { status: string }) => o.status)).toEqual(["REJECTED"]);
    const audit = await query(`SELECT 1 FROM audit_log WHERE entity_type = 'sm_alert' AND entity_id = $1 AND event_type = 'AI_DRAFT_REJECTED'`, [alertId]);
    expect(audit.rows).toHaveLength(1);
    const act = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/actions`, { actionType: "ACKNOWLEDGE" });
    expect(act.statusCode).toBe(409);
    expect(body(act).aiDraft.resolution).toBe("REJECTED");
    expect(await dbError(`UPDATE sm_alert SET state_id = 'NEW' WHERE alert_id = $1`, [alertId])).toMatch(/^AI_GATE_SIGNOFF_REQUIRED/);
    expect(await dbError(`UPDATE sm_alert SET is_ai_draft = false WHERE alert_id = $1`, [alertId])).toMatch(/^AI_GATE_SIGNOFF_REQUIRED/);
  });

  it.skipIf(!DB_READY)("REJECT of a classification without draft alerts keeps the legacy no-op result", async () => {
    const ci = await query(`INSERT INTO content_item (platform, platform_post_id, content_text) VALUES ('twitter', $1, 'ppb005 none') RETURNING content_id`, [`ppb005-n-${randomUUID()}`]);
    const cr = await query(
      `INSERT INTO classification_result (entity_type, entity_id, category, risk_score, classified_by_llm, review_status) VALUES ('content_item', $1, 'X', 70, TRUE, 'AUTO_ACCEPTED') RETURNING classification_id`,
      [ci.rows[0].content_id],
    );
    const s = await inject(env.app, stateDlg, "POST", signoffUrl(cr.rows[0].classification_id), { decision: "REJECT", basis: OTHER_BASIS });
    expect(s.statusCode, s.body).toBe(200);
    expect(body(s).legacyState).toEqual({});
  });
});

describe("AM-PPB005: alerts from REVIEWED classifications behave as before", () => {
  it.skipIf(!DB_READY)("POST /classify on a REVIEWED classification → a normal alert; actions succeed", async () => {
    const { alertId, classificationId, status } = await classifyRouteAlert("REVIEWED");
    expect(status).toBe(200);
    expect(await row("sm_alert", "alert_id", alertId)).toMatchObject({ is_ai_draft: false, ai_draft_resolution: null, source_classification_id: classificationId });
    const ack = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/actions`, { actionType: "ACKNOWLEDGE" });
    expect(ack.statusCode, ack.body).toBe(200);
    const fp = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/false-positive`, { reason: "checked: not relevant" });
    expect(fp.statusCode, fp.body).toBe(200);
  });

  it.skipIf(!DB_READY)("an alert not created from a classification is never a draft", async () => {
    const r = await query(`INSERT INTO sm_alert (alert_type, title) VALUES ('MANUAL', 'ppb005 manual') RETURNING alert_id, is_ai_draft`);
    expect(r.rows[0].is_ai_draft).toBe(false);
    const ack = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${r.rows[0].alert_id}/actions`, { actionType: "ACKNOWLEDGE" });
    expect(ack.statusCode, ack.body).toBe(200);
  });
});

describe("migration 072_ai_draft_alert.sql on pre-existing rows (rolled back)", () => {
  it.skipIf(!DB_READY)("links pre-existing classification alerts, drafts only the open ones, changes no legacy column, and is idempotent", async () => {
    const sql = readFileSync(path.resolve(__dirname, "..", "..", "migrations", "072_ai_draft_alert.sql"), "utf8");
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const mk = async (state: string, review: string | null, assigned: string | null = null) => {
        const ci = await c.query(`INSERT INTO content_item (platform, platform_post_id, content_text) VALUES ('twitter', $1, 'ppb005 mig') RETURNING content_id`, [`ppb005-m-${randomUUID()}`]);
        const contentId = ci.rows[0].content_id;
        let cid: string | null = null;
        if (review) {
          // a REVIEWED row cannot be inserted as AI-originated without a signed output; an officer-classified one can
          const officer = review === "REVIEWED";
          const cr = await c.query(
            `INSERT INTO classification_result (entity_type, entity_id, category, risk_score, classified_by, classified_by_llm, review_status) VALUES ('content_item', $1, 'X', 70, $2, $3, $4) RETURNING classification_id`,
            [contentId, officer ? "officer" : "SYSTEM", !officer, review],
          );
          cid = cr.rows[0].classification_id;
        }
        // pre-072 shape: no link, not a draft
        const a = await c.query(
          `INSERT INTO sm_alert (alert_type, title, content_id, state_id, assigned_to) VALUES ('AUTO_DETECTED', 'ppb005 mig', $1, $2, $3) RETURNING alert_id`,
          [contentId, state, assigned],
        );
        return { alertId: a.rows[0].alert_id as string, cid };
      };
      const openNew = await mk("NEW", "AUTO_ACCEPTED");
      const openReview = await mk("IN_REVIEW", "NEEDS_REVIEW", env.signer.userId);
      const closed = await mk("CONVERTED_TO_CASE", "AUTO_ACCEPTED");
      const fp = await mk("FALSE_POSITIVE", "AUTO_ACCEPTED");
      const reviewed = await mk("NEW", "REVIEWED");
      const noClass = await mk("NEW", null);
      const ids = [openNew, openReview, closed, fp, reviewed, noClass].map((x) => x.alertId);
      const snap = async () =>
        (await c.query(`SELECT alert_id, state_id, assigned_to, pending_approval, escalation_level, priority, is_ai_draft, source_classification_id FROM sm_alert WHERE alert_id = ANY($1::uuid[]) ORDER BY alert_id`, [ids])).rows;
      const before = await snap();

      await c.query(sql);
      const after1 = await snap();
      const byId = (rows: Array<Record<string, unknown>>, id: string) => rows.find((r) => r.alert_id === id)!;
      expect(byId(after1, openNew.alertId)).toMatchObject({ is_ai_draft: true, source_classification_id: openNew.cid });
      expect(byId(after1, openReview.alertId)).toMatchObject({ is_ai_draft: true, source_classification_id: openReview.cid, assigned_to: env.signer.userId, state_id: "IN_REVIEW" });
      expect(byId(after1, closed.alertId)).toMatchObject({ is_ai_draft: false, source_classification_id: closed.cid, state_id: "CONVERTED_TO_CASE" });
      expect(byId(after1, fp.alertId)).toMatchObject({ is_ai_draft: false, source_classification_id: fp.cid });
      expect(byId(after1, reviewed.alertId)).toMatchObject({ is_ai_draft: false, source_classification_id: null });
      expect(byId(after1, noClass.alertId)).toMatchObject({ is_ai_draft: false, source_classification_id: null });
      // no legacy column changed on any row
      for (const b of before) {
        const a = byId(after1, b.alert_id as string);
        expect({ s: a.state_id, as: a.assigned_to, p: a.pending_approval, e: a.escalation_level, pr: a.priority }).toEqual({ s: b.state_id, as: b.assigned_to, p: b.pending_approval, e: b.escalation_level, pr: b.priority });
      }
      // idempotent: a second run changes nothing
      await c.query(sql);
      expect(await snap()).toEqual(after1);
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
  });
});
