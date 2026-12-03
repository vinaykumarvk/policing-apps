// FR-012-legacy §10 "App tests the FR-012 build must add" — Social Media (TS-FR012-INT-03; `npm run test:social-media -- legacy-gate`).
// Every S-path goes through signOffAndApply (one transaction: lazy raise / sign / legacy UPDATE / ai_output_use).
import { asRuntimeLogin, createLocalUser, forceExpireOutput, posting, ssoSession } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { raiseOutput } from "@puda/ai-signoff";
import pg from "pg";
import { pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { checkAndEscalate, requestAiEscalation } from "../services/auto-escalation";
import {
  GOOD_BASIS,
  GUNTUR_DIST,
  GUNTUR_DIST_ID,
  GUNTUR_PS01,
  GUNTUR_PS01_ID,
  PUNCT_BASIS,
  SHORT_BASIS,
  body,
  gateRows,
  inject,
  newAlert,
  newCase,
  row,
  smEnv,
  statuteIds,
  unlinkedAutoMapping,
  type SmEnv,
} from "./helpers/sm-signoff";

let env: SmEnv;

/** an output raised directly (test-only requester / node) and, optionally, linked to the row */
async function rawOutput(o: { type: string; subjectRef: string | null; node: string; requestedBy: string; payload?: object; link?: { table: string; pkCol: string; pk: string } }) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const { outputId } = await raiseOutput(c, {
      app: "social-media",
      outputType: o.type,
      subjectRef: o.subjectRef,
      nodePath: o.node,
      payload: o.payload ?? {},
      modelRef: "test",
      requestedBy: o.requestedBy,
    });
    if (o.link) await c.query(`UPDATE ${o.link.table} SET ai_output_id = $1 WHERE ${o.link.pkCol} = $2`, [outputId, o.link.pk]);
    await c.query("COMMIT");
    return outputId as string;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

async function sqlError(sql: string, params: unknown[] = []): Promise<string> {
  try {
    await query(sql, params);
    return "OK";
  } catch (e) {
    return String((e as Error).message).split(":")[0];
  }
}

const confirm = (who: string, id: string, payload?: unknown) => inject(env.app, who, "PATCH", `/api/v1/legal/mappings/${id}/confirm`, payload);
const review = (who: string, id: string, payload?: unknown) => inject(env.app, who, "PATCH", `/api/v1/legal/mappings/${id}/review`, payload);

beforeAll(async () => {
  env = await smEnv();
  if (!DB_READY) return;
  // Guntur PS 01 reports to the Guntur district (S-3 moves an approved escalation to the parent unit)
  await query(`UPDATE organization_unit SET parent_unit_id = $2 WHERE unit_id = $1`, [GUNTUR_PS01_ID, GUNTUR_DIST_ID]);
});

afterAll(async () => {
  if (DB_READY) await query(`UPDATE organization_unit SET parent_unit_id = NULL WHERE unit_id = $1`, [GUNTUR_PS01_ID]);
  await env?.app.close();
  vi.unstubAllEnvs();
});

describe("S-7 / S-8 legal mapping confirm and review (API-LEG-007/008)", () => {
  it.skipIf(!DB_READY)("happy flow: unlinked AUTO row → lazy raise + sign + confirm in one transaction (legacy columns, ai_signoff, ai_output_use)", async () => {
    const alertId = await newAlert();
    const id = await unlinkedAutoMapping(alertId);
    const res = await confirm(env.signer.session, id, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    const b = body(res);
    expect(b.outputStatus).toBe("SIGNED_CONCUR");
    expect(b.legacyState).toMatchObject({ reviewer_status: "APPROVED", confirmed: true });
    const lm = await row("legal_mapping", "mapping_id", id);
    expect(lm.confirmed).toBe(true);
    expect(lm.reviewer_status).toBe("APPROVED");
    expect(lm.confirmed_by).toBe(env.signer.userId);
    expect(lm.ai_output_id).toBe(b.outputId);
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.outputs).toHaveLength(1);
    expect(g.outputs[0].requested_by).toBe("system:social-media:legacy-backfill");
    expect(g.signoffs).toEqual([expect.objectContaining({ decision: "CONCUR", signer_user_id: env.signer.username, signer_rank_level: 4, signer_node_path: GUNTUR_DIST })]);
    expect(g.uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("old one-click calls (no decision / basis, old review body) → 400 VALIDATION_ERROR; nothing changed", async () => {
    const id = await unlinkedAutoMapping(await newAlert());
    for (const res of [
      await confirm(env.signer.session, id),
      await confirm(env.signer.session, id, {}),
      await review(env.signer.session, id, { decision: "APPROVED", reason: "ok" }),
      await confirm(env.signer.session, id, { decision: "CONCUR" }),
    ]) {
      expect(res.statusCode, res.body).toBe(400);
      expect(body(res).error).toBe("VALIDATION_ERROR");
    }
    expect((await row("legal_mapping", "mapping_id", id)).confirmed).toBe(false);
    expect((await gateRows(query, `legal_mapping:${id}`)).outputs).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("basis missing / 19 chars / > 4000 chars → 400 VALIDATION_ERROR; 25-char punctuation basis → 400 AI_SIGNOFF_BASIS_INVALID; no row changed", async () => {
    const id = await unlinkedAutoMapping(await newAlert());
    for (const basis of [undefined, SHORT_BASIS, "word ".repeat(801)]) {
      const res = await confirm(env.signer.session, id, { decision: "CONCUR", ...(basis !== undefined ? { basis } : {}) });
      expect(res.statusCode, res.body).toBe(400);
      expect(body(res).error).toBe("VALIDATION_ERROR");
    }
    const res = await confirm(env.signer.session, id, { decision: "CONCUR", basis: PUNCT_BASIS + "!!" });
    expect(res.statusCode, res.body).toBe(400);
    expect(body(res).error).toBe("AI_SIGNOFF_BASIS_INVALID");
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.outputs).toHaveLength(0); // the lazy raise rolled back with the refused sign-off
    expect(g.signoffs).toHaveLength(0);
    expect((await row("legal_mapping", "mapping_id", id)).confirmed).toBe(false);
  });

  it.skipIf(!DB_READY)("requester signs → 403 AI_SIGNOFF_SELF", async () => {
    const alertId = await newAlert();
    const id = await unlinkedAutoMapping(alertId);
    await rawOutput({ type: "LEGAL_SECTION_SUGGESTION", subjectRef: `legal_mapping:${id}`, node: GUNTUR_DIST, requestedBy: env.signer.username, link: { table: "legal_mapping", pkCol: "mapping_id", pk: id } });
    const res = await confirm(env.signer.session, id, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(403);
    expect(body(res).error).toBe("AI_SIGNOFF_SELF");
  });

  it.skipIf(!DB_READY)("out of jurisdiction → 403 AI_SIGNOFF_OUT_OF_SCOPE; below rank → 403 AI_SIGNOFF_RANK", async () => {
    const id = await unlinkedAutoMapping(await newAlert());
    const oos = await confirm(env.outOfScope.session, id, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(oos.statusCode, oos.body).toBe(403);
    expect(body(oos).error).toBe("AI_SIGNOFF_OUT_OF_SCOPE");
    const low = await confirm(env.lowRank.session, id, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(low.statusCode, low.body).toBe(403);
    expect(body(low).error).toBe("AI_SIGNOFF_RANK");
    expect((await gateRows(query, `legal_mapping:${id}`)).signoffs).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("output node not covering the row's unit → 403 AI_GATE_UNIT_MISMATCH; nothing written", async () => {
    const id = await unlinkedAutoMapping(await newAlert());
    const out = await rawOutput({ type: "LEGAL_SECTION_SUGGESTION", subjectRef: `legal_mapping:${id}`, node: "ap.rng_eluru", requestedBy: "system:test", link: { table: "legal_mapping", pkCol: "mapping_id", pk: id } });
    const res = await confirm(env.outOfScope.session, id, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(403);
    expect(body(res).error).toBe("AI_GATE_UNIT_MISMATCH");
    expect((await query(`SELECT status FROM ai_output WHERE output_id = $1`, [out])).rows[0].status).toBe("PENDING_REVIEW");
    expect((await gateRows(query, `legal_mapping:${id}`)).signoffs).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("REJECT (own basis) → REJECT sign-off + reviewer_status REJECTED; link kept; not approvable with that output afterwards", async () => {
    const id = await unlinkedAutoMapping(await newAlert());
    const res = await review(env.signer.session, id, { decision: "REJECT", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    const outId = body(res).outputId;
    expect(body(res).outputStatus).toBe("REJECTED");
    const lm = await row("legal_mapping", "mapping_id", id);
    expect(lm.reviewer_status).toBe("REJECTED");
    expect(lm.ai_output_id).toBe(outId);
    expect(lm.rationale_text).toContain(GOOD_BASIS);
    expect(await sqlError(`UPDATE legal_mapping SET confirmed = true WHERE mapping_id = $1`, [id])).toBe("AI_GATE_SIGNOFF_REQUIRED");
    const again = await confirm(env.signer2.session, id, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(again.statusCode, again.body).toBe(409);
    expect(body(again).error).toBe("AI_SIGNOFF_NOT_PENDING");
  });

  it.skipIf(!DB_READY)("MODIFY replaces the statute (SIGNED_MODIFIED); an invalid statute rolls the whole sign-off back (TC-028)", async () => {
    const [s1, s2] = await statuteIds(2);
    const id = await unlinkedAutoMapping(await newAlert(), s1);
    const bad = await review(env.signer.session, id, { decision: "MODIFY", basis: GOOD_BASIS, modifiedPayload: { statuteId: "00000000-0000-4000-8000-000000000000" } });
    expect(bad.statusCode, bad.body).toBe(400);
    const g0 = await gateRows(query, `legal_mapping:${id}`);
    expect(g0.signoffs).toHaveLength(0); // the legacy UPDATE failed after the INSERT ai_signoff: nothing remains
    expect(g0.uses).toHaveLength(0);
    expect(g0.outputs).toHaveLength(0);
    const res = await review(env.signer.session, id, { decision: "MODIFY", basis: GOOD_BASIS, modifiedPayload: { statuteId: s2 } });
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res).outputStatus).toBe("SIGNED_MODIFIED");
    expect((await row("legal_mapping", "mapping_id", id)).statute_id).toBe(s2);
  });

  it.skipIf(!DB_READY)("concurrent double approve → exactly one 200, the other 409 AI_SIGNOFF_NOT_PENDING", async () => {
    const id = await unlinkedAutoMapping(await newAlert());
    await rawOutput({ type: "LEGAL_SECTION_SUGGESTION", subjectRef: `legal_mapping:${id}`, node: GUNTUR_DIST, requestedBy: "system:test", link: { table: "legal_mapping", pkCol: "mapping_id", pk: id } });
    const [a, b] = await Promise.all([
      confirm(env.signer.session, id, { decision: "CONCUR", basis: GOOD_BASIS }),
      confirm(env.signer2.session, id, { decision: "CONCUR", basis: GOOD_BASIS }),
    ]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes, `${a.body} ${b.body}`).toEqual([200, 409]);
    expect(body(a.statusCode === 409 ? a : b).error).toBe("AI_SIGNOFF_NOT_PENDING");
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.signoffs).toHaveLength(1);
    expect(g.uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("security review S-01: a pending AI suggestion cannot be copied as a MANUAL mapping (409 CONFLICT); an analyst-only role → 403 FORBIDDEN", async () => {
    const alertId = await newAlert();
    const sid = (await statuteIds(12))[11];
    const ai = await unlinkedAutoMapping(alertId, sid);
    const copy = await inject(env.app, env.signer.session, "POST", "/api/v1/legal/mappings", { entityType: "sm_alert", entityId: alertId, statuteId: sid });
    expect([copy.statusCode, body(copy).error], copy.body).toEqual([409, "CONFLICT"]);
    expect((await query(`SELECT count(*)::int AS n FROM legal_mapping WHERE entity_id = $1 AND mapping_source = 'MANUAL'`, [alertId])).rows[0].n).toBe(0);
    const u = await createLocalUser(query, { prefix: "p12sm-s01", roleKeys: ["INTELLIGENCE_ANALYST"], unitId: GUNTUR_DIST_ID });
    const analystOnly = await ssoSession(env.app, env.pair, { appId: "social-media", cookieName: "sm_auth", username: u.username, postings: [posting(GUNTUR_DIST, 4)] });
    const denied = await inject(env.app, analystOnly, "POST", "/api/v1/legal/mappings", { entityType: "sm_alert", entityId: alertId, statuteId: (await statuteIds(13))[12] });
    expect([denied.statusCode, body(denied).error], denied.body).toEqual([403, "FORBIDDEN"]);
    // once the AI suggestion is rejected through the gate, an officer may add the statute manually
    const rej = await inject(env.app, env.signer.session, "PATCH", `/api/v1/legal/mappings/${ai}/review`, { decision: "REJECT", basis: GOOD_BASIS });
    expect(rej.statusCode, rej.body).toBe(200);
    const after = await inject(env.app, env.signer.session, "POST", "/api/v1/legal/mappings", { entityType: "sm_alert", entityId: alertId, statuteId: sid });
    expect(after.statusCode, after.body).toBe(201);
  });

  it.skipIf(!DB_READY)("security repair P12-R2: manual add — entity type matched case-insensitively (409 on a pending AI row), unknown type → 400, missing / out-of-jurisdiction entity → 404", async () => {
    const alertId = await newAlert();
    const ids = await statuteIds(16);
    await unlinkedAutoMapping(alertId, ids[14]);
    const copy = await inject(env.app, env.signer.session, "POST", "/api/v1/legal/mappings", { entityType: " SM_Alert ", entityId: alertId, statuteId: ids[14] });
    expect([copy.statusCode, body(copy).error], copy.body).toEqual([409, "CONFLICT"]);
    const unknown = await inject(env.app, env.signer.session, "POST", "/api/v1/legal/mappings", { entityType: "alert", entityId: alertId, statuteId: ids[14] });
    expect([unknown.statusCode, body(unknown).error], unknown.body).toEqual([400, "UNKNOWN_ENTITY_TYPE"]);
    const missing = await inject(env.app, env.signer.session, "POST", "/api/v1/legal/mappings", { entityType: "sm_alert", entityId: "00000000-0000-4000-8000-000000000001", statuteId: ids[15] });
    expect(missing.statusCode, missing.body).toBe(404);
    const oos = await inject(env.app, env.outOfScope.session, "POST", "/api/v1/legal/mappings", { entityType: "sm_alert", entityId: alertId, statuteId: ids[15] });
    expect(oos.statusCode, oos.body).toBe(404);
    expect((await query(`SELECT count(*)::int AS n FROM legal_mapping WHERE entity_id = $1 AND mapping_source = 'MANUAL'`, [alertId])).rows[0].n).toBe(0);
    const ok = await inject(env.app, env.signer.session, "POST", "/api/v1/legal/mappings", { entityType: "SM_ALERT", entityId: alertId, statuteId: ids[15] });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(body(ok).entity_type).toBe("sm_alert");
  });

  it.skipIf(!DB_READY)("S-10: POST /legal/map raises + links a LEGAL_SECTION_SUGGESTION per AUTO row (system:social-media:legal-mapper)", async () => {
    const alertId = await newAlert();
    await query(`UPDATE sm_alert SET description = (SELECT array_to_string(keywords, ' ') FROM statute_library WHERE is_active AND cardinality(keywords) > 0 LIMIT 1) WHERE alert_id = $1`, [alertId]);
    const res = await inject(env.app, env.analyst.session, "POST", "/api/v1/legal/map", { entityType: "sm_alert", entityId: alertId });
    expect(res.statusCode, res.body).toBe(200);
    const maps = body(res).mappings as Array<{ mapping_id: string; ai_output_id: string }>;
    expect(maps.length).toBeGreaterThan(0);
    for (const m of maps) {
      expect(m.ai_output_id).toBeTruthy();
      const o = (await query(`SELECT requested_by, subject_ref, output_type FROM ai_output WHERE output_id = $1`, [m.ai_output_id])).rows[0];
      expect(o).toEqual({ requested_by: "system:social-media:legal-mapper", subject_ref: `legal_mapping:${m.mapping_id}`, output_type: "LEGAL_SECTION_SUGGESTION" });
    }
  });

  it.skipIf(!DB_READY)("RULE_ENGINE is an admitted mapping_source (CAV-C03b) and is gated", async () => {
    const [sid] = await statuteIds(1);
    const r = await query(
      `INSERT INTO legal_mapping (entity_type, entity_id, statute_id, mapping_source, reviewer_status) VALUES ('sm_alert', $1, $2, 'RULE_ENGINE', 'PENDING') RETURNING mapping_id`,
      [await newAlert(), sid],
    );
    expect(await sqlError(`UPDATE legal_mapping SET confirmed = true WHERE mapping_id = $1`, [r.rows[0].mapping_id])).toBe("AI_GATE_SIGNOFF_REQUIRED");
    expect(await sqlError(`UPDATE legal_mapping SET mapping_source = 'MANUAL' WHERE mapping_id = $1`, [r.rows[0].mapping_id])).toBe("AI_GATE_ORIGIN_ONE_WAY");
  });
});

describe("S-1..S-6 sm_alert escalations (API-LEG-001..005, CAV-C03a)", () => {
  it.skipIf(!DB_READY)("AI-sourced request → approve (CONCUR) is a sign-off: ESCALATED, unit → parent, level + 1, link + ai_output_use", async () => {
    const alertId = await newAlert();
    const outId = await requestAiEscalation(alertId, "classifier recommends escalation", "classifier");
    expect(outId).toBeTruthy();
    const before = await row("sm_alert", "alert_id", alertId);
    expect(before).toMatchObject({ pending_approval: true, escalation_source: "AI", ai_output_id: outId });
    const res = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/escalation/approve`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res).outputId).toBe(outId);
    const a = await row("sm_alert", "alert_id", alertId);
    expect(a).toMatchObject({ state_id: "ESCALATED", pending_approval: false, unit_id: GUNTUR_DIST_ID, escalated_from_unit_id: GUNTUR_PS01_ID, escalation_level: 1, ai_output_id: outId });
    expect((await gateRows(query, `sm_alert:${alertId}`)).uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("old one-click approve → 400; MODIFY on ESCALATION → 422 AI_SIGNOFF_MODIFY_NOT_ALLOWED (taxonomy status); REJECT keeps the link", async () => {
    const alertId = await newAlert();
    const outId = await requestAiEscalation(alertId, "rule recommends escalation", "rule-engine");
    const old = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/escalation/approve`);
    expect(old.statusCode, old.body).toBe(400);
    const mod = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/escalation/approve`, { decision: "MODIFY", basis: GOOD_BASIS, modifiedPayload: { toUnitId: GUNTUR_DIST_ID } });
    expect(mod.statusCode, mod.body).toBe(422);
    expect(body(mod).error).toBe("AI_SIGNOFF_MODIFY_NOT_ALLOWED");
    const wrongDecision = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/escalation/reject`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(wrongDecision.statusCode).toBe(400);
    const rej = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/escalation/reject`, { decision: "REJECT", basis: GOOD_BASIS });
    expect(rej.statusCode, rej.body).toBe(200);
    expect(body(rej).outputStatus).toBe("REJECTED");
    const a = await row("sm_alert", "alert_id", alertId);
    expect(a).toMatchObject({ pending_approval: false, ai_output_id: outId });
    expect(a.state_id).toBe("NEW");
  });

  it.skipIf(!DB_READY)("OFFICER-sourced request (S-1) and SLA-sourced request (S-2) are approved without any AI output (not gated)", async () => {
    const officerAlert = await newAlert();
    const req = await inject(env.app, env.analyst.session, "POST", `/api/v1/alerts/${officerAlert}/escalate`, { reason: "officer needs supervisor" });
    expect(req.statusCode, req.body).toBe(200);
    expect(await row("sm_alert", "alert_id", officerAlert)).toMatchObject({ escalation_source: "OFFICER", approval_requested_by: env.analyst.userId });
    const ok = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${officerAlert}/escalation/approve`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(ok.statusCode, ok.body).toBe(200);
    const a = await row("sm_alert", "alert_id", officerAlert);
    expect(a.state_id).toBe("ESCALATED");
    expect(a.escalation_reason).toContain(GOOD_BASIS);
    expect((await gateRows(query, `sm_alert:${officerAlert}`)).outputs).toHaveLength(0);

    // S-2: the SLA scheduler path (checkAndEscalate) — a dedicated rule/priority so no other alert is touched
    const slaAlert = await newAlert();
    await query(`UPDATE sm_alert SET priority = 'P12SLA', created_at = now() - interval '2 hours' WHERE alert_id = $1`, [slaAlert]);
    const rule = await query(`INSERT INTO sla_rule (priority, entity_type, sla_minutes, escalate_to_parent) VALUES ('P12SLA', 'sm_alert', 1, TRUE) RETURNING *`);
    try {
      expect(await checkAndEscalate()).toBeGreaterThanOrEqual(1);
    } finally {
      await query(`UPDATE sla_rule SET is_active = FALSE WHERE priority = 'P12SLA'`);
    }
    expect(rule.rows[0]).toBeTruthy();
    expect(await row("sm_alert", "alert_id", slaAlert)).toMatchObject({ pending_approval: true, escalation_source: "SLA" });
    expect((await gateRows(query, `sm_alert:${slaAlert}`)).outputs).toHaveLength(0);
    const slaOk = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${slaAlert}/escalation/approve`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(slaOk.statusCode, slaOk.body).toBe(200);
    expect((await row("sm_alert", "alert_id", slaAlert)).state_id).toBe("ESCALATED");
    expect((await gateRows(query, `sm_alert:${slaAlert}`)).outputs).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("relabelling an open AI escalation (AI→SLA/OFFICER, NULL→SLA/OFFICER) → AI_GATE_ORIGIN_ONE_WAY; after close any source is allowed", async () => {
    const aiAlert = await newAlert();
    await requestAiEscalation(aiAlert, "AI request", "classifier");
    expect(await sqlError(`UPDATE sm_alert SET escalation_source = 'SLA' WHERE alert_id = $1`, [aiAlert])).toBe("AI_GATE_ORIGIN_ONE_WAY");
    expect(await sqlError(`UPDATE sm_alert SET escalation_source = 'OFFICER' WHERE alert_id = $1`, [aiAlert])).toBe("AI_GATE_ORIGIN_ONE_WAY");
    const nullAlert = await newAlert();
    await query(`UPDATE sm_alert SET pending_approval = TRUE WHERE alert_id = $1`, [nullAlert]);
    expect(await sqlError(`UPDATE sm_alert SET escalation_source = 'SLA' WHERE alert_id = $1`, [nullAlert])).toBe("AI_GATE_ORIGIN_ONE_WAY");
    expect(await sqlError(`UPDATE sm_alert SET escalation_source = 'OFFICER' WHERE alert_id = $1`, [nullAlert])).toBe("AI_GATE_ORIGIN_ONE_WAY");

    // the approved AI escalation stays AI while ESCALATED: an officer's next request is refused through the API (409)
    const ok = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${aiAlert}/escalation/approve`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(ok.statusCode, ok.body).toBe(200);
    const relabel = await inject(env.app, env.analyst.session, "POST", `/api/v1/alerts/${aiAlert}/escalate`, { reason: "officer step" });
    expect(relabel.statusCode, relabel.body).toBe(409);
    expect(body(relabel).error).toBe("AI_GATE_ORIGIN_ONE_WAY");

    // closed (no escalation open): the next request states its own source
    await query(`UPDATE sm_alert SET pending_approval = FALSE WHERE alert_id = $1`, [nullAlert]);
    expect(await sqlError(`UPDATE sm_alert SET escalation_source = 'OFFICER' WHERE alert_id = $1`, [nullAlert])).toBe("OK");
  });

  it.skipIf(!DB_READY)("S-6: AUTO_ESCALATE without a decision is raise-only by the system (no state change); an HTTP caller cannot raise it (403, security review S-05); with a sign-off it escalates in one transaction", async () => {
    const alertId = await newAlert();
    const forged = await inject(env.app, env.analyst.session, "POST", `/api/v1/alerts/${alertId}/transition`, { transitionId: "AUTO_ESCALATE" });
    expect([forged.statusCode, body(forged).error], forged.body).toEqual([403, "FORBIDDEN"]);
    expect(await row("sm_alert", "alert_id", alertId)).toMatchObject({ pending_approval: false, ai_output_id: null });
    const outId = await requestAiEscalation(alertId, "Automatic escalation recommended", "auto-escalate");
    expect(outId).toBeTruthy();
    expect(await row("sm_alert", "alert_id", alertId)).toMatchObject({ state_id: "NEW", pending_approval: true, escalation_source: "AI", ai_output_id: outId });
    const onlyDecision = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/transition`, { transitionId: "AUTO_ESCALATE", decision: "CONCUR" });
    expect(onlyDecision.statusCode).toBe(400);
    const signed = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/transition`, { transitionId: "AUTO_ESCALATE", decision: "CONCUR", basis: GOOD_BASIS });
    expect(signed.statusCode, signed.body).toBe(200);
    expect(body(signed).outputId).toBe(outId);
    expect(await row("sm_alert", "alert_id", alertId)).toMatchObject({ state_id: "ESCALATED_CONTROL_ROOM", pending_approval: false, ai_output_id: outId });
    expect((await gateRows(query, `sm_alert:${alertId}`)).uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("S-6 ESCALATE_CR by an analyst is OFFICER-sourced (not gated); S-5 ESCALATE from an escalated alert → 409 CONFLICT", async () => {
    const alertId = await newAlert(GUNTUR_PS01_ID, { state: "IN_REVIEW" });
    const res = await inject(env.app, env.analyst.session, "POST", `/api/v1/alerts/${alertId}/transition`, { transitionId: "ESCALATE_CR" });
    expect(res.statusCode, res.body).toBe(200);
    expect(await row("sm_alert", "alert_id", alertId)).toMatchObject({ state_id: "ESCALATED_CONTROL_ROOM", escalation_source: "OFFICER" });
    expect((await gateRows(query, `sm_alert:${alertId}`)).outputs).toHaveLength(0);
    const again = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${alertId}/actions`, { actionType: "ESCALATE" });
    expect(again.statusCode, again.body).toBe(409);
    expect(body(again).error).toBe("CONFLICT");
    const fresh = await newAlert();
    const esc = await inject(env.app, env.signer.session, "POST", `/api/v1/alerts/${fresh}/actions`, { actionType: "ESCALATE" });
    expect(esc.statusCode, esc.body).toBe(200);
    expect(await row("sm_alert", "alert_id", fresh)).toMatchObject({ state_id: "ESCALATED", escalation_source: "OFFICER" });
  });

  it.skipIf(!DB_READY)("an AI escalation cannot be approved by a direct UPDATE (AI_GATE_SIGNOFF_REQUIRED)", async () => {
    const alertId = await newAlert();
    await requestAiEscalation(alertId, "AI request", "classifier");
    expect(await sqlError(`UPDATE sm_alert SET state_id = 'ESCALATED', pending_approval = FALSE WHERE alert_id = $1`, [alertId])).toBe("AI_GATE_SIGNOFF_REQUIRED");
  });
});

describe("S-13 / S-14 AI-assisted report_instance (API-LEG-012/016/017)", () => {
  async function aiReport(): Promise<{ reportId: string; outputId: string }> {
    const caseId = await newCase();
    const gen = await rawOutput({ type: "DRAFTED_DOCUMENT", subjectRef: null, node: GUNTUR_PS01, requestedBy: env.analyst.username, payload: { contentHash: "x" } });
    const res = await inject(env.app, env.analyst.session, "POST", "/api/v1/reports", { caseId, title: "p12 AI report", content_jsonb: { summary: "generated text" }, outputId: gen });
    expect(res.statusCode, res.body).toBe(201);
    const b = body(res);
    expect(b.report.ai_assisted).toBe(true);
    const sub = await inject(env.app, env.analyst.session, "POST", `/api/v1/reports/${b.report.report_id}/transition`, { transitionId: "SUBMIT" });
    expect(sub.statusCode, sub.body).toBe(200);
    return { reportId: b.report.report_id, outputId: b.outputId };
  }

  it.skipIf(!DB_READY)("security repair P12-R1: lazy re-raise after EXPIRY carries the last human requester — that officer's APPROVE → 403 AI_SIGNOFF_SELF; another eligible officer signs", async () => {
    const { reportId, outputId } = await aiReport();
    // a later human request for the same report by the supervisor, then both outputs expire
    const mine = await rawOutput({ type: "DRAFTED_DOCUMENT", subjectRef: `report_instance:${reportId}`, node: GUNTUR_PS01, requestedBy: env.signer.username, payload: { contentHash: "x" } });
    await forceExpireOutput(pool, outputId);
    await forceExpireOutput(pool, mine);
    const approve = { transitionId: "APPROVE", decision: "CONCUR", basis: GOOD_BASIS };
    const self = await inject(env.app, env.signer.session, "POST", `/api/v1/reports/${reportId}/transition`, approve);
    expect(self.statusCode, self.body).toBe(403);
    expect(body(self).error).toBe("AI_SIGNOFF_SELF");
    expect((await row("report_instance", "report_id", reportId)).state_id).toBe("IN_REVIEW");
    expect((await gateRows(query, `report_instance:${reportId}`)).signoffs).toHaveLength(0);
    const ok = await inject(env.app, env.signer2.session, "POST", `/api/v1/reports/${reportId}/transition`, approve);
    expect(ok.statusCode, ok.body).toBe(200);
    const g = await gateRows(query, `report_instance:${reportId}`);
    expect(g.outputs.map((o: { requested_by: string }) => o.requested_by)).not.toContain("system:social-media:legacy-backfill");
    expect(g.signoffs).toEqual([expect.objectContaining({ signer_user_id: env.signer2.username.toLowerCase() })]);
  });

  it.skipIf(!DB_READY)("save with outputId links the report's own DRAFTED_DOCUMENT (ai_assisted); APPROVE one-click → 400; with a sign-off → stamp + transition in one transaction", async () => {
    const { reportId, outputId } = await aiReport();
    const r0 = await row("report_instance", "report_id", reportId);
    expect(r0).toMatchObject({ ai_assisted: true, ai_output_id: outputId });
    const o = (await query(`SELECT subject_ref, requested_by FROM ai_output WHERE output_id = $1`, [outputId])).rows[0];
    expect(o).toEqual({ subject_ref: `report_instance:${reportId}`, requested_by: env.analyst.username });
    const old = await inject(env.app, env.signer.session, "POST", `/api/v1/reports/${reportId}/transition`, { transitionId: "APPROVE" });
    expect(old.statusCode, old.body).toBe(400);
    expect(body(old).error).toBe("VALIDATION_ERROR");
    const self = await inject(env.app, env.analyst.session, "POST", `/api/v1/reports/${reportId}/transition`, { transitionId: "APPROVE", decision: "CONCUR", basis: GOOD_BASIS });
    expect([403]).toContain(self.statusCode);
    const res = await inject(env.app, env.signer.session, "POST", `/api/v1/reports/${reportId}/transition`, { transitionId: "APPROVE", decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    expect(await row("report_instance", "report_id", reportId)).toMatchObject({ state_id: "APPROVED", approved_by: env.signer.userId, ai_output_id: outputId });
    expect((await gateRows(query, `report_instance:${reportId}`)).uses).toHaveLength(1);

    // link swap on the approved row outside an approval event → AI_GATE_LINK_FROZEN
    const other = await rawOutput({ type: "DRAFTED_DOCUMENT", subjectRef: `report_instance:${reportId}`, node: GUNTUR_PS01, requestedBy: "system:test" });
    expect(await sqlError(`UPDATE report_instance SET ai_output_id = $2 WHERE report_id = $1`, [reportId, other])).toBe("AI_GATE_LINK_FROZEN");
    // ai_assisted is derived from the link (one-way): an attempt to clear it leaves it true
    await sqlError(`UPDATE report_instance SET ai_assisted = false WHERE report_id = $1`, [reportId]);
    expect((await row("report_instance", "report_id", reportId)).ai_assisted).toBe(true);
  });

  it.skipIf(!DB_READY)("stored content changed after the raise → 409 CONFLICT (contentHash); nothing written", async () => {
    const { reportId, outputId } = await aiReport();
    await query(`UPDATE report_instance SET content_jsonb = '{"summary":"edited behind the gate"}' WHERE report_id = $1`, [reportId]);
    const res = await inject(env.app, env.signer.session, "POST", `/api/v1/reports/${reportId}/transition`, { transitionId: "APPROVE", decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(409);
    expect(body(res).error).toBe("CONFLICT");
    expect((await query(`SELECT status FROM ai_output WHERE output_id = $1`, [outputId])).rows[0].status).toBe("PENDING_REVIEW");
    expect((await row("report_instance", "report_id", reportId)).state_id).toBe("IN_REVIEW");
  });

  it.skipIf(!DB_READY)("REJECT → REJECT sign-off + REJECT transition (DRAFT); link kept", async () => {
    const { reportId, outputId } = await aiReport();
    const res = await inject(env.app, env.signer.session, "POST", `/api/v1/reports/${reportId}/transition`, { transitionId: "REJECT", decision: "REJECT", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    expect(await row("report_instance", "report_id", reportId)).toMatchObject({ state_id: "DRAFT", ai_output_id: outputId, approved_by: null });
    expect((await query(`SELECT status FROM ai_output WHERE output_id = $1`, [outputId])).rows[0].status).toBe("REJECTED");
  });

});

describe("runtime login probes (CAV-B05, §10 last row)", () => {
  it.skipIf(!DB_READY)("as sm_api: ALTER TABLE … DISABLE TRIGGER denied; INSERT INTO ai_output_use denied", async () => {
    await asRuntimeLogin("social-media", async (c) => {
      const who = await c.query(`SELECT current_user AS u`);
      expect(who.rows[0].u).toBe("sm_runtime"); // the runtime grant group every sm_api / sm_worker login inherits from
      for (const sql of [
        "ALTER TABLE legal_mapping DISABLE TRIGGER trg_gate",
        "ALTER TABLE sm_alert DISABLE TRIGGER trg_gate",
        "INSERT INTO ai_output_use (output_id, subject_ref) VALUES (gen_random_uuid(), 'probe')",
        "SELECT count(*) FROM ai_output_use",
      ]) {
        const err = await c.query(sql).then(() => null, (e: { code?: string }) => e.code);
        expect(err, sql).toBe("42501");
      }
    });
  });
});

describe("security repair P12-R3: sign-off audit failures are never silent", () => {
  it("auditSignoff: a failed audit_event write is logged as a structured error with metric audit_write_failed_total (never thrown, never silent)", async () => {
    const { auditSignoff } = await import("../ai-signoff-audit");
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const failing = { query: async () => { throw new Error("audit store unavailable"); } } as never;
      await expect(
        auditSignoff({ actorUserId: "probe", action: "signoff.submit", resource: "ai_output:x", scopePaths: [], outcome: "ALLOWED", requestId: "r-1", detail: {} }, failing),
      ).resolves.toBeUndefined();
      const logged = spy.mock.calls.map((c) => String(c[0])).find((l) => l.includes("audit_write_failed_total"));
      expect(logged).toBeDefined();
      expect(JSON.parse(logged!)).toMatchObject({ level: "error", app: "social-media", action: "signoff.submit", metric: "audit_write_failed_total" });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("security repair P12-R3: AI_OUTPUT_RAISE audit of a report save is written in the save transaction", () => {
  it.skipIf(!DB_READY)("auditRaiseInTx: a rolled-back raise leaves no audit row; a committed one leaves exactly one; a failing audit write does not abort the caller's transaction", async () => {
    const { auditRaiseInTx } = await import("../ai-signoff-audit");
    const { randomUUID } = await import("node:crypto");
    const ids = [randomUUID(), randomUUID()]; // fresh ids: the suite may run twice on one test DB (P12-X2 then P12-X6)
    const entry = (outputId: string) => ({ outputId, outputType: "DRAFTED_DOCUMENT", subjectRef: "report_instance:probe", requestedBy: "probe", requestId: "p12-r3" });
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await auditRaiseInTx(entry(ids[0]), c);
      await c.query("ROLLBACK");
      await c.query("BEGIN");
      await auditRaiseInTx(entry(ids[1]), c);
      // an audit write failure inside the savepoint: the caller's transaction stays usable and commits
      const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await auditRaiseInTx({ ...entry("not-a-uuid") }, c);
        expect(spy.mock.calls.some((x) => String(x[0]).includes("audit_write_failed_total"))).toBe(true);
      } finally {
        spy.mockRestore();
      }
      await c.query("SELECT 1");
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const n = async (id: string) => (await query(`SELECT count(*)::int AS n FROM audit_log WHERE entity_id = $1::uuid AND event_type = 'AI_OUTPUT_RAISE'`, [id])).rows[0].n;
    expect(await n(ids[0])).toBe(0);
    expect(await n(ids[1])).toBe(1);
  });
});

describe("security repair P12-R6: a signed (REVIEWED) classification is never re-scored behind the sign-off", () => {
  it.skipIf(!DB_READY)("re-classification (classifyEntity upsert) leaves a REVIEWED row's category / risk / review_status as signed; an unsigned row is still re-scored", async () => {
    const { classifyEntity } = await import("../services/classifier");
    const reviewed = await newAlert();
    const open = await newAlert();
    for (const id of [reviewed, open]) await query(`UPDATE sm_alert SET description = 'synthetic narcotics sale ganja drugs supply text' WHERE alert_id = $1`, [id]);
    // a REVIEWED row as signOffAndApply leaves it (fixture written with the triggers skipped on the throwaway test DB)
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL session_replication_role = replica");
      for (const [id, st] of [[reviewed, "REVIEWED"], [open, "AUTO_ACCEPTED"]]) {
        await c.query(
          `INSERT INTO classification_result (entity_type, entity_id, category, risk_score, classified_by_llm, review_status)
           VALUES ('sm_alert', $1, 'SIGNED_CATEGORY', 11, true, $2)`,
          [id, st],
        );
      }
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const kept = await classifyEntity("sm_alert", reviewed);
    expect(kept).toMatchObject({ category: "SIGNED_CATEGORY", review_status: "REVIEWED" });
    expect(Number(kept.risk_score)).toBe(11);
    expect((await row("classification_result", "entity_id", reviewed))).toMatchObject({ category: "SIGNED_CATEGORY", review_status: "REVIEWED" });
    const rescored = await classifyEntity("sm_alert", open);
    expect(rescored.category).not.toBe("SIGNED_CATEGORY");
  });
});
