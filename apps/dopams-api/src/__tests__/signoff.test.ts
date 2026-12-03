// TS-FR012-INT-01 (dopams part; `npm run test:dopams -- signoff`): every DOPAMS legacy approval path records through
// the sign-off gate (FR-012-legacy §5 D-1, D-2, D-3, D-4, D-5, D-7, D-8, D-10, D-12, D-14): raise → sign (another
// officer, basis) → approve in ONE transaction — legacy columns, ai_signoff and ai_output_use together; and an approval
// without a signed output is refused by the database (AI_GATE_SIGNOFF_REQUIRED). AT-FR012-26, AT-FR012-27.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { gateRows } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";
import { autoMapEntity } from "../services/legal-mapper";
import {
  DISTRICT,
  body,
  concur,
  inject,
  newAlert,
  newMapping,
  newSubject,
  newTemplate,
  posting,
  reject,
  row,
  setupFr012,
  type Fr012Env,
  type Officer,
} from "./fr012-fixtures";

let env: Fr012Env;
let requester: Officer; // SUPERVISORY_OFFICER, SP at the district
let signer: Officer; // another SUPERVISORY_OFFICER, SP at the district

beforeAll(async () => {
  if (!DB_READY) return;
  env = await setupFr012();
  requester = await env.officer("fr012-req", ["SUPERVISORY_OFFICER"], [posting(DISTRICT, 4)]);
  signer = await env.officer("fr012-sig", ["SUPERVISORY_OFFICER"], [posting(DISTRICT, 4)]);
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

describe("TS-FR012-INT-01 dopams legacy paths record through the gate", () => {
  it.skipIf(!DB_READY)("D-1 + D-2 (AT-FR012-26): request raises+links an ESCALATION by the requester; another officer's approve signs and escalates in one transaction", async () => {
    const alertId = await newAlert(env.unit.unitId);
    const req = await inject(env.app, requester.token, "POST", `/api/v1/alerts/${alertId}/escalate`, { reason: "SLA risk on narcotics lead" });
    expect(req.statusCode, req.body).toBe(200);
    const outputId = body(req).outputId as string;
    expect((await row("alert", "alert_id", alertId)).ai_output_id).toBe(outputId);
    let g = await gateRows(query, `alert:${alertId}`);
    expect(g.outputs).toEqual([expect.objectContaining({ output_id: outputId, status: "PENDING_REVIEW", requested_by: requester.username, output_type: "ESCALATION" })]);

    const res = await inject(env.app, signer.token, "POST", `/api/v1/alerts/${alertId}/escalation/approve`, concur());
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res)).toMatchObject({ outputId, outputStatus: "SIGNED_CONCUR", legacyState: { state_id: "ESCALATED", pending_approval: false, escalation_level: 1 } });
    const a = await row("alert", "alert_id", alertId);
    expect(a).toMatchObject({ state_id: "ESCALATED", pending_approval: false, escalation_level: 1, approved_by: signer.userId, ai_output_id: outputId });
    g = await gateRows(query, `alert:${alertId}`);
    expect(g.signoffs).toEqual([expect.objectContaining({ output_id: outputId, decision: "CONCUR", signer_user_id: signer.username, signer_rank_level: 4, signer_node_path: DISTRICT })]);
    expect(g.uses).toEqual([{ output_id: outputId, subject_ref: `alert:${alertId}` }]);
  });

  it.skipIf(!DB_READY)("D-3: reject is a REJECT sign-off; the legacy reject is applied and the link kept", async () => {
    const alertId = await newAlert(env.unit.unitId);
    const req = await inject(env.app, requester.token, "POST", `/api/v1/alerts/${alertId}/escalate`, { reason: "Repeat offender pattern" });
    expect(req.statusCode, req.body).toBe(200);
    const outputId = body(req).outputId;
    const res = await inject(env.app, signer.token, "POST", `/api/v1/alerts/${alertId}/escalation/reject`, reject());
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res).outputStatus).toBe("REJECTED");
    expect(await row("alert", "alert_id", alertId)).toMatchObject({ state_id: "ASSIGNED", pending_approval: false, ai_output_id: outputId });
    const g = await gateRows(query, `alert:${alertId}`);
    expect(g.signoffs.map((s) => s.decision)).toEqual(["REJECT"]);
    expect(g.uses).toEqual([]);
  });

  it.skipIf(!DB_READY)("D-4: the ESCALATE action is a sign-off (lazy raise of an unlinked alert, system requester)", async () => {
    const alertId = await newAlert(env.unit.unitId);
    const res = await inject(env.app, signer.token, "POST", `/api/v1/alerts/${alertId}/actions`, { actionType: "ESCALATE", ...concur() });
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res)).toMatchObject({ success: true, action: "ESCALATE", outputStatus: "SIGNED_CONCUR", newSeverity: "CRITICAL" });
    const a = await row("alert", "alert_id", alertId);
    expect(a.state_id).toBe("ESCALATED");
    const g = await gateRows(query, `alert:${alertId}`);
    expect(g.outputs).toEqual([expect.objectContaining({ requested_by: "system:dopams:legacy-backfill", status: "SIGNED_CONCUR" })]);
    expect(a.ai_output_id).toBe(g.outputs[0].output_id);
    expect(g.uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("D-5: the workflow ESCALATE transition runs inside the sign-off transaction", async () => {
    const alertId = await newAlert(env.unit.unitId);
    const res = await inject(env.app, signer.token, "POST", `/api/v1/alerts/${alertId}/transition`, { transitionId: "ESCALATE", ...concur() });
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res).legacyState).toEqual({ state_id: "ESCALATED" });
    expect((await row("alert", "alert_id", alertId)).state_id).toBe("ESCALATED");
    expect((await gateRows(query, `alert:${alertId}`)).uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("D-7 (AT-FR012-27): confirm of an unlinked AUTO mapping lazily raises, signs and confirms together", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const res = await inject(env.app, signer.token, "PATCH", `/api/v1/legal/mappings/${mappingId}/confirm`, concur());
    expect(res.statusCode, res.body).toBe(200);
    const m = await row("legal_mapping", "mapping_id", mappingId);
    expect(m).toMatchObject({ confirmed: true, confirmed_by: signer.userId, reviewer_status: "APPROVED" });
    const g = await gateRows(query, `legal_mapping:${mappingId}`);
    expect(g.outputs).toEqual([expect.objectContaining({ output_id: m.ai_output_id, status: "SIGNED_CONCUR", output_type: "LEGAL_SECTION_SUGGESTION" })]);
    expect(g.uses).toEqual([{ output_id: m.ai_output_id, subject_ref: `legal_mapping:${mappingId}` }]);
  });

  it.skipIf(!DB_READY)("D-8: review REJECT records the sign-off and stores the basis as rationale_text (reviewer_status, not review_status)", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const basis = "Section does not apply because no commercial quantity was seized";
    const res = await inject(env.app, signer.token, "PATCH", `/api/v1/legal/mappings/${mappingId}/review`, reject(basis));
    expect(res.statusCode, res.body).toBe(200);
    expect(await row("legal_mapping", "mapping_id", mappingId)).toMatchObject({ reviewer_status: "REJECTED", reviewed_by: signer.userId, confirmed: false, rationale_text: basis });
  });

  it.skipIf(!DB_READY)("D-10: each AUTO mapping is raised (system:dopams:legal-mapper) and linked when inserted", async () => {
    const kw = await query(`SELECT keywords FROM statute_library WHERE is_active AND array_length(keywords, 1) > 0 LIMIT 1`);
    const alertId = await newAlert(env.unit.unitId);
    const rows = await autoMapEntity("dopams_alert", alertId, `seized ${(kw.rows[0].keywords as string[]).join(" ")}`);
    expect(rows.length).toBeGreaterThan(0);
    for (const m of rows) {
      const g = await gateRows(query, `legal_mapping:${m.mapping_id}`);
      expect(g.outputs).toEqual([expect.objectContaining({ output_id: m.ai_output_id, requested_by: "system:dopams:legal-mapper", status: "PENDING_REVIEW" })]);
    }
  });

  it.skipIf(!DB_READY)("D-12: a UNOCROSS draft is raised+linked by its creator; another officer's approve signs it", async () => {
    const subjectId = await newSubject(env.unit.unitId);
    const templateId = await newTemplate(requester.token, env.app);
    const created = await inject(env.app, requester.token, "POST", "/api/v1/unocross/drafts", { templateId, subjectIds: [subjectId] });
    expect(created.statusCode, created.body).toBe(201);
    const draftId = body(created).draft.draft_id as string;
    const outputId = body(created).outputId as string;
    expect((await gateRows(query, `unocross_draft:${draftId}`)).outputs).toEqual([
      expect.objectContaining({ output_id: outputId, requested_by: requester.username, output_type: "DRAFTED_DOCUMENT" }),
    ]);
    expect((await inject(env.app, requester.token, "POST", `/api/v1/unocross/drafts/${draftId}/submit`)).statusCode).toBe(200);
    const res = await inject(env.app, signer.token, "POST", `/api/v1/unocross/drafts/${draftId}/approve`, concur());
    expect(res.statusCode, res.body).toBe(200);
    expect(await row("unocross_draft", "draft_id", draftId)).toMatchObject({ state_id: "APPROVED", approved_by: signer.userId, ai_output_id: outputId });
    expect((await gateRows(query, `unocross_draft:${draftId}`)).uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("approve without a signed output: a direct legacy UPDATE is refused by the database (AI_GATE_SIGNOFF_REQUIRED)", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    await expect(query(`UPDATE legal_mapping SET confirmed = true, confirmed_at = now() WHERE mapping_id = $1`, [mappingId])).rejects.toThrow(/^AI_GATE_SIGNOFF_REQUIRED/);
    const alertId = await newAlert(env.unit.unitId);
    await expect(query(`UPDATE alert SET state_id = 'ESCALATED' WHERE alert_id = $1`, [alertId])).rejects.toThrow(/^AI_GATE_SIGNOFF_REQUIRED/);
    expect((await row("legal_mapping", "mapping_id", mappingId)).confirmed).toBe(false);
  });
});
