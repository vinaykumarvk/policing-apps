// TS-FR012-INT-03 (dopams part; `npm run test:dopams -- legacy-gate`): FR-012-legacy §10 "App tests the FR-012 build
// must add" for DOPAMS, plus TC-024 (registry before insert / startup check), TC-028 (single transaction / rollback),
// TC-048 (concurrent double approve). AT-FR012-28, AT-FR012-29, AT-FR012-30, AT-FR012-E06..E08 (API side).
import { asRuntimeLogin } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { signOffAndApply, raiseOutput, type LegacyStateRegistry, type VerifiedPrincipal } from "@puda/ai-signoff";
import { GOOD_BASIS, PUNCT_BASIS, SHORT_BASIS, createLocalUser, forceExpireOutput, gateRows } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { DOPAMS_LEGACY_REGISTRY, legalMappingHandler } from "../ai-signoff-registry";
import { startupRegistryCheck } from "../ai-signoff-audit";
import { slaExecuteTransition } from "../sla-scheduler";
import {
  DISTRICT,
  OTHER_DISTRICT,
  anyStatute,
  body,
  concur,
  delegationToken,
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
let requester: Officer;
let signer: Officer;
let signer2: Officer;
let lowRank: Officer;
let outOfScope: Officer;

beforeAll(async () => {
  if (!DB_READY) return;
  env = await setupFr012();
  requester = await env.officer("lg-req", ["SUPERVISORY_OFFICER"], [posting(DISTRICT, 4)]);
  signer = await env.officer("lg-sig", ["SUPERVISORY_OFFICER"], [posting(DISTRICT, 4)]);
  signer2 = await env.officer("lg-sig2", ["SUPERVISORY_OFFICER"], [posting(DISTRICT, 5, "DIG", "Deputy Inspector General")]);
  lowRank = await env.officer("lg-ci", ["SUPERVISORY_OFFICER"], [posting(DISTRICT, 2, "CI", "Circle Inspector")]);
  outOfScope = await env.officer("lg-oos", ["SUPERVISORY_OFFICER"], [posting(OTHER_DISTRICT, 4)]);
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

const principalOf = (o: Officer): VerifiedPrincipal => ({ username: o.username, source: "session", scopePaths: o.postings.map((p) => p.path), postings: o.postings, roles: ["SUPERVISORY_OFFICER"] });

async function requestedEscalation(by: Officer = requester): Promise<{ alertId: string; outputId: string }> {
  const alertId = await newAlert(env.unit.unitId);
  const r = await inject(env.app, by.token, "POST", `/api/v1/alerts/${alertId}/escalate`, { reason: "Escalation for gate test" });
  expect(r.statusCode, r.body).toBe(200);
  return { alertId, outputId: body(r).outputId };
}

describe("§10 request validation — old one-click calls and basis rules (AT-FR012-28)", () => {
  it.skipIf(!DB_READY)("old one-click calls (no decision/basis) → 400 VALIDATION_ERROR on every DOPAMS approve/confirm path; nothing changes", async () => {
    const { alertId } = await requestedEscalation();
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const calls: Array<[string, string, unknown]> = [
      ["POST", `/api/v1/alerts/${alertId}/escalation/approve`, {}],
      ["POST", `/api/v1/alerts/${alertId}/escalation/reject`, {}],
      ["PATCH", `/api/v1/legal/mappings/${mappingId}/confirm`, {}],
      ["PATCH", `/api/v1/legal/mappings/${mappingId}/review`, { decision: "APPROVED" }],
      ["POST", `/api/v1/unocross/drafts/${alertId}/approve`, { approved: true }],
      ["POST", `/api/v1/alerts/${alertId}/actions`, { actionType: "ESCALATE" }],
      ["POST", `/api/v1/alerts/${alertId}/transition`, { transitionId: "ESCALATE" }],
    ];
    for (const [m, url, payload] of calls) {
      const res = await inject(env.app, signer.token, m, url, payload);
      expect(res.statusCode, `${m} ${url}: ${res.body}`).toBe(400);
      expect(body(res).error).toBe("VALIDATION_ERROR");
    }
    expect(await row("alert", "alert_id", alertId)).toMatchObject({ pending_approval: true, state_id: "ASSIGNED" });
    expect((await row("legal_mapping", "mapping_id", mappingId)).confirmed).toBe(false);
  });

  it.skipIf(!DB_READY)("basis missing / 19 chars / > 4000 → 400 VALIDATION_ERROR; ≥ 20 chars failing the word rule → 400 AI_SIGNOFF_BASIS_INVALID; no row changed", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const url = `/api/v1/legal/mappings/${mappingId}/confirm`;
    for (const b of [{ decision: "CONCUR" }, concur(SHORT_BASIS), concur("x".repeat(4001)), { decision: "MAYBE", basis: GOOD_BASIS }]) {
      const res = await inject(env.app, signer.token, "PATCH", url, b);
      expect(res.statusCode, res.body).toBe(400);
      expect(body(res).error).toBe("VALIDATION_ERROR");
    }
    const res = await inject(env.app, signer.token, "PATCH", url, concur(PUNCT_BASIS));
    expect(res.statusCode, res.body).toBe(400);
    expect(body(res).error).toBe("AI_SIGNOFF_BASIS_INVALID");
    expect((await row("legal_mapping", "mapping_id", mappingId)).confirmed).toBe(false);
    expect((await gateRows(query, `legal_mapping:${mappingId}`)).outputs).toEqual([]); // the lazy raise rolled back too
  });

  it.skipIf(!DB_READY)("the body never carries rank, node or time (signerRank / signedAt → 400)", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    for (const extra of [{ signerRank: "DGP" }, { signedAt: "2020-01-01T00:00:00Z" }, { signerNodePath: "ap" }]) {
      const res = await inject(env.app, signer.token, "PATCH", `/api/v1/legal/mappings/${mappingId}/confirm`, { ...concur(), ...extra });
      expect(res.statusCode).toBe(400);
    }
  });
});

describe("§10 signer rules through the legacy wrappers (AT-FR012-29)", () => {
  it.skipIf(!DB_READY)("approve by the requester → 403 AI_SIGNOFF_SELF", async () => {
    const { alertId } = await requestedEscalation(requester);
    const res = await inject(env.app, requester.token, "POST", `/api/v1/alerts/${alertId}/escalation/approve`, concur());
    expect(res.statusCode, res.body).toBe(403);
    expect(body(res).error).toBe("AI_SIGNOFF_SELF");
    expect((await row("alert", "alert_id", alertId)).pending_approval).toBe(true);
  });

  it.skipIf(!DB_READY)("security repair P12-R1: after the requester's output EXPIRES, the requester's approve lazily re-raises AS the requester → 403 AI_SIGNOFF_SELF; another eligible officer still signs", async () => {
    const { alertId, outputId } = await requestedEscalation(requester);
    await forceExpireOutput(pool, outputId);
    let res = await inject(env.app, requester.token, "POST", `/api/v1/alerts/${alertId}/escalation/approve`, concur());
    expect(res.statusCode, res.body).toBe(403);
    expect(body(res).error).toBe("AI_SIGNOFF_SELF");
    expect((await row("alert", "alert_id", alertId)).pending_approval).toBe(true);
    expect((await gateRows(query, `alert:${alertId}`)).signoffs).toEqual([]);
    res = await inject(env.app, signer.token, "POST", `/api/v1/alerts/${alertId}/escalation/approve`, concur());
    expect(res.statusCode, res.body).toBe(200);
    const g = await gateRows(query, `alert:${alertId}`);
    expect(g.outputs.map((o: { requested_by: string }) => o.requested_by)).toEqual([requester.username.toLowerCase(), requester.username.toLowerCase()]);
    expect(g.signoffs).toEqual([expect.objectContaining({ signer_user_id: signer.username.toLowerCase(), decision: "CONCUR" })]);
  });

  it.skipIf(!DB_READY)("out of jurisdiction → 403 AI_SIGNOFF_OUT_OF_SCOPE; below the type's rank → 403 AI_SIGNOFF_RANK", async () => {
    const { alertId } = await requestedEscalation();
    let res = await inject(env.app, outOfScope.token, "POST", `/api/v1/alerts/${alertId}/escalation/approve`, concur());
    expect(res.statusCode, res.body).toBe(403);
    expect(body(res).error).toBe("AI_SIGNOFF_OUT_OF_SCOPE");
    res = await inject(env.app, lowRank.token, "POST", `/api/v1/alerts/${alertId}/escalation/approve`, concur());
    expect(res.statusCode, res.body).toBe(403);
    expect(body(res).error).toBe("AI_SIGNOFF_RANK");
    expect((await gateRows(query, `alert:${alertId}`)).signoffs).toEqual([]);
  });

  it.skipIf(!DB_READY)("output node not covering the row's unit → 403 AI_GATE_UNIT_MISMATCH (database R2), nothing written", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await raiseOutput(c, {
        app: "dopams", outputType: "LEGAL_SECTION_SUGGESTION", subjectRef: `legal_mapping:${mappingId}`, nodePath: OTHER_DISTRICT,
        payload: { probe: "unit-mismatch" }, modelRef: "test", requestedBy: "system:dopams:test",
      });
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const res = await inject(env.app, outOfScope.token, "PATCH", `/api/v1/legal/mappings/${mappingId}/confirm`, concur());
    expect(res.statusCode, res.body).toBe(403);
    expect(body(res).error).toBe("AI_GATE_UNIT_MISMATCH");
    expect((await row("legal_mapping", "mapping_id", mappingId)).confirmed).toBe(false);
    expect((await gateRows(query, `legal_mapping:${mappingId}`)).signoffs).toEqual([]);
  });

  it.skipIf(!DB_READY)("a service / system principal can never create a sign-off (AMB-17) → 403 FORBIDDEN", async () => {
    const svc = await createLocalUser(query, { prefix: "svc_fr012", roleKeys: ["SUPERVISORY_OFFICER"], unitId: env.unit.unitId });
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const dlg = await delegationToken(env.pair, { aud: "dopams", username: svc.username, postings: [posting(DISTRICT, 7)] });
    const res = await inject(env.app, dlg, "POST", `/api/v1/ai-outputs/subjects/${encodeURIComponent(`legal_mapping:${mappingId}`)}/signoff`, concur());
    expect(res.statusCode, res.body).toBe(403);
    expect(body(res).error).toBe("FORBIDDEN");
    expect((await gateRows(query, `legal_mapping:${mappingId}`)).outputs).toEqual([]);
  });
});

describe("§10 decision semantics", () => {
  it.skipIf(!DB_READY)("REJECT keeps ai_output_id; the row cannot be approved with the rejected output (AI_GATE_SIGNOFF_REQUIRED), and a REJECTED mapping is decided (security repair P12-R5: no re-raise + approve, forensic/sm parity)", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const res = await inject(env.app, signer.token, "PATCH", `/api/v1/legal/mappings/${mappingId}/review`, reject());
    expect(res.statusCode, res.body).toBe(200);
    const m = await row("legal_mapping", "mapping_id", mappingId);
    expect(m.ai_output_id).toBe(body(res).outputId);
    expect(body(res).outputStatus).toBe("REJECTED");
    await expect(query(`UPDATE legal_mapping SET confirmed = true, confirmed_at = now() WHERE mapping_id = $1`, [mappingId])).rejects.toThrow(/^AI_GATE_SIGNOFF_REQUIRED/);
    // security repair P12-R5: a REJECTED AI mapping cannot be lazily re-raised and approved (was: a fresh output + confirm)
    const again = await inject(env.app, signer2.token, "PATCH", `/api/v1/legal/mappings/${mappingId}/confirm`, concur());
    expect(again.statusCode, again.body).toBe(409);
    expect(body(again).error).toBe("AI_SIGNOFF_NOT_PENDING");
    expect(await row("legal_mapping", "mapping_id", mappingId)).toMatchObject({ confirmed: false, reviewer_status: "REJECTED", ai_output_id: m.ai_output_id });
    expect((await gateRows(query, `legal_mapping:${mappingId}`)).outputs).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("MODIFY on a legal suggestion replaces the statute (SIGNED_MODIFIED); MODIFY on ESCALATION → 422 AI_SIGNOFF_MODIFY_NOT_ALLOWED", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId), "AUTO", 0);
    const other = await anyStatute(1);
    const res = await inject(env.app, signer.token, "PATCH", `/api/v1/legal/mappings/${mappingId}/confirm`, { decision: "MODIFY", basis: GOOD_BASIS, modifiedPayload: { statuteId: other } });
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res).outputStatus).toBe("SIGNED_MODIFIED");
    expect(await row("legal_mapping", "mapping_id", mappingId)).toMatchObject({ statute_id: other, confirmed: true });

    const { alertId } = await requestedEscalation();
    const esc = await inject(env.app, signer.token, "POST", `/api/v1/alerts/${alertId}/escalation/approve`, { decision: "MODIFY", basis: GOOD_BASIS, modifiedPayload: { toUnitId: null } });
    expect(esc.statusCode, esc.body).toBe(422);
    expect(body(esc).error).toBe("AI_SIGNOFF_MODIFY_NOT_ALLOWED");
  });

  it.skipIf(!DB_READY)("DRAFTED_DOCUMENT contentHash mismatch (content edited after the raise) → 409 CONFLICT; nothing approved", async () => {
    const subjectId = await newSubject(env.unit.unitId);
    const templateId = await newTemplate(requester.token, env.app);
    const created = await inject(env.app, requester.token, "POST", "/api/v1/unocross/drafts", { templateId, subjectIds: [subjectId] });
    const draftId = body(created).draft.draft_id as string;
    expect((await inject(env.app, requester.token, "POST", `/api/v1/unocross/drafts/${draftId}/submit`)).statusCode).toBe(200);
    await query(`UPDATE unocross_draft SET content_jsonb = content_jsonb || '{"edited": true}'::jsonb WHERE draft_id = $1`, [draftId]);
    const res = await inject(env.app, signer.token, "POST", `/api/v1/unocross/drafts/${draftId}/approve`, concur());
    expect(res.statusCode, res.body).toBe(409);
    expect(body(res).error).toBe("CONFLICT");
    expect((await row("unocross_draft", "draft_id", draftId)).state_id).toBe("PENDING_APPROVAL");
  });

  it.skipIf(!DB_READY)("security review S-01: a pending AI suggestion cannot be copied as a MANUAL mapping (409 CONFLICT); an analyst role → 403 FORBIDDEN", async () => {
    const alertId = await newAlert(env.unit.unitId);
    const statute = await anyStatute(9);
    const ai = await newMapping(alertId, "AUTO", 9);
    const copy = await inject(env.app, signer.token, "POST", "/api/v1/legal/mappings", { entityType: "dopams_alert", entityId: alertId, statuteId: statute });
    expect([copy.statusCode, body(copy).error], copy.body).toEqual([409, "CONFLICT"]);
    expect((await query(`SELECT count(*)::int AS n FROM legal_mapping WHERE entity_id = $1 AND mapping_source = 'MANUAL'`, [alertId])).rows[0].n).toBe(0);
    const analyst = await env.officer("lg-s01-analyst", ["INTELLIGENCE_ANALYST"], [posting(DISTRICT, 4)]);
    const denied = await inject(env.app, analyst.token, "POST", "/api/v1/legal/mappings", { entityType: "dopams_alert", entityId: alertId, statuteId: await anyStatute(10) });
    expect([denied.statusCode, body(denied).error], denied.body).toEqual([403, "FORBIDDEN"]);
    // once the AI suggestion is rejected through the gate, an officer may add the statute manually
    const rej = await inject(env.app, signer.token, "PATCH", `/api/v1/legal/mappings/${ai}/review`, reject());
    expect(rej.statusCode, rej.body).toBe(200);
    const after = await inject(env.app, signer.token, "POST", "/api/v1/legal/mappings", { entityType: "dopams_alert", entityId: alertId, statuteId: statute });
    expect(after.statusCode, after.body).toBe(201);
  });

  it.skipIf(!DB_READY)("security repair P12-R2: the S-01 duplicate check matches every entity_type alias; writes are canonical; the entity must exist in the caller's jurisdiction (404)", async () => {
    const alertId = await newAlert(env.unit.unitId);
    const statute = await anyStatute(11);
    // a pending AI suggestion stored under the short alias (as /legal/map stored it before the repair)
    await query(`INSERT INTO legal_mapping (entity_type, entity_id, statute_id, mapping_source, confidence) VALUES ('alert', $1, $2, 'AUTO', 80)`, [alertId, statute]);
    for (const entityType of ["dopams_alert", "alert", "alerts", " ALERT "]) {
      const copy = await inject(env.app, signer.token, "POST", "/api/v1/legal/mappings", { entityType, entityId: alertId, statuteId: statute });
      expect([copy.statusCode, body(copy).error], `${entityType}: ${copy.body}`).toEqual([409, "CONFLICT"]);
    }
    expect((await query(`SELECT count(*)::int AS n FROM legal_mapping WHERE entity_id = $1 AND mapping_source = 'MANUAL'`, [alertId])).rows[0].n).toBe(0);
    // unknown type → 400; missing entity / outside the caller's jurisdiction → 404 (nothing written)
    const unknown = await inject(env.app, signer.token, "POST", "/api/v1/legal/mappings", { entityType: "spaceship", entityId: alertId, statuteId: await anyStatute(12) });
    expect([unknown.statusCode, body(unknown).error], unknown.body).toEqual([400, "UNKNOWN_ENTITY_TYPE"]);
    const missing = await inject(env.app, signer.token, "POST", "/api/v1/legal/mappings", { entityType: "alert", entityId: "00000000-0000-4000-8000-000000000001", statuteId: await anyStatute(12) });
    expect(missing.statusCode, missing.body).toBe(404);
    const oos = await inject(env.app, outOfScope.token, "POST", "/api/v1/legal/mappings", { entityType: "alert", entityId: alertId, statuteId: await anyStatute(12) });
    expect(oos.statusCode, oos.body).toBe(404);
    expect((await query(`SELECT count(*)::int AS n FROM legal_mapping WHERE entity_id = $1 AND mapping_source = 'MANUAL'`, [alertId])).rows[0].n).toBe(0);
    // an allowed manual add under an alias is stored canonically
    const ok = await inject(env.app, signer.token, "POST", "/api/v1/legal/mappings", { entityType: "Alert", entityId: alertId, statuteId: await anyStatute(12) });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(body(ok).entity_type).toBe("dopams_alert");
    // /legal/map normalises the alias too, and the read route still lists rows stored under any alias
    const kw = (await query(`SELECT keywords FROM statute_library WHERE is_active = true AND array_length(keywords, 1) > 0 LIMIT 1`)).rows[0]?.keywords?.[0];
    if (kw) {
      await query(`UPDATE alert SET description = $2 WHERE alert_id = $1`, [alertId, `synthetic ${kw} narrative`]);
      const mapped = await inject(env.app, signer.token, "POST", "/api/v1/legal/map", { entityType: "alert", entityId: alertId });
      expect(mapped.statusCode, mapped.body).toBe(200);
      for (const m of body(mapped).mappings as Array<{ entity_type: string }>) expect(m.entity_type).toBe("dopams_alert");
    }
    const listed = await inject(env.app, signer.token, "GET", `/api/v1/legal/mappings/dopams_alert/${alertId}`);
    expect(listed.statusCode, listed.body).toBe(200);
    expect(JSON.stringify(body(listed))).toContain(statute);
  });

  it.skipIf(!DB_READY)("D-4: ESCALATE action on an ESCALATED alert → 409 CONFLICT (§3.3 residual)", async () => {
    const alertId = await newAlert(env.unit.unitId);
    expect((await inject(env.app, signer.token, "POST", `/api/v1/alerts/${alertId}/actions`, { actionType: "ESCALATE", ...concur() })).statusCode).toBe(200);
    const res = await inject(env.app, signer2.token, "POST", `/api/v1/alerts/${alertId}/actions`, { actionType: "ESCALATE", ...concur() });
    expect(res.statusCode, res.body).toBe(409);
    expect(body(res).error).toBe("CONFLICT");
    expect((await gateRows(query, `alert:${alertId}`)).signoffs).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("D-5: system AUTO_ESCALATE (SLA scheduler) is raise-only — no state change, a pending request with a linked output", async () => {
    const alertId = await newAlert(env.unit.unitId);
    const r = await slaExecuteTransition(alertId, "dopams_alert", "AUTO_ESCALATE", "SYSTEM", "SYSTEM", ["SYSTEM"], "SLA breached");
    expect(r.success).toBe(true);
    const a = await row("alert", "alert_id", alertId);
    expect(a).toMatchObject({ state_id: "ASSIGNED", pending_approval: true });
    const g = await gateRows(query, `alert:${alertId}`);
    expect(g.outputs).toEqual([expect.objectContaining({ output_id: a.ai_output_id, requested_by: "system:dopams:sla-scheduler", status: "PENDING_REVIEW" })]);
    expect(g.signoffs).toEqual([]);
    // the officer's approve then escalates it
    const res = await inject(env.app, signer.token, "POST", `/api/v1/alerts/${alertId}/escalation/approve`, concur());
    expect(res.statusCode, res.body).toBe(200);
    expect((await row("alert", "alert_id", alertId)).state_id).toBe("ESCALATED");
  });

  it.skipIf(!DB_READY)("dopams classification_result sign-off: ai_signoff recorded, row unchanged (§4.3: no approval state)", async () => {
    const alertId = await newAlert(env.unit.unitId);
    const c = await query(
      `INSERT INTO classification_result (entity_type, entity_id, category, risk_score) VALUES ('dopams_alert', $1, 'NARCOTICS', 70) RETURNING *`,
      [alertId],
    );
    const before = c.rows[0];
    const dlg = await delegationToken(env.pair, { aud: "dopams", username: signer.username, postings: signer.postings });
    const ref = `classification_result:${before.classification_id}`;
    const res = await inject(env.app, dlg, "POST", `/api/v1/ai-outputs/subjects/${encodeURIComponent(ref)}/signoff`, concur());
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res).legacyState).toEqual({});
    const after = await row("classification_result", "classification_id", before.classification_id);
    const { ai_output_id: _l, updated_at: _u, ...rest } = after;
    const { ai_output_id: _l0, updated_at: _u0, ...rest0 } = before;
    expect(rest).toEqual(rest0);
    expect((await gateRows(query, ref)).signoffs).toHaveLength(1);
  });
});

describe("§10 one code path, one transaction (TC-024, TC-028, TC-048)", () => {
  it.skipIf(!DB_READY)("TC-048 / AT-FR012-30: concurrent double approve → exactly one 200, the other 409 AI_SIGNOFF_NOT_PENDING", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const url = `/api/v1/legal/mappings/${mappingId}/confirm`;
    const [a, b] = await Promise.all([inject(env.app, signer.token, "PATCH", url, concur()), inject(env.app, signer2.token, "PATCH", url, concur())]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes, `${a.body} | ${b.body}`).toEqual([200, 409]);
    expect(body([a, b].find((r) => r.statusCode === 409)!).error).toBe("AI_SIGNOFF_NOT_PENDING");
    const g = await gateRows(query, `legal_mapping:${mappingId}`);
    expect(g.signoffs).toHaveLength(1);
    expect(g.uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("TC-028: a failing legacy UPDATE rolls back the sign-off — no ai_signoff, no ai_output_use, no lazily raised output", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const failing: LegacyStateRegistry = {
      ...DOPAMS_LEGACY_REGISTRY,
      legal_mapping: {
        ...legalMappingHandler,
        async apply(client, pk, outcome, ctx) {
          await legalMappingHandler.apply(client, pk, outcome, ctx);
          await client.query("SELECT 1/0"); // injected failure after the legacy UPDATE
          return {};
        },
      },
    };
    const c = await pool.connect();
    try {
      await expect(
        signOffAndApply(c, failing, { subjectRef: `legal_mapping:${mappingId}`, principal: principalOf(signer), decision: "CONCUR", basis: GOOD_BASIS, requestId: "tc-028" }),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    } finally {
      c.release();
    }
    const g = await gateRows(query, `legal_mapping:${mappingId}`);
    expect(g).toEqual({ outputs: [], signoffs: [], uses: [] });
    expect(await row("legal_mapping", "mapping_id", mappingId)).toMatchObject({ confirmed: false, ai_output_id: null });
  });

  it.skipIf(!DB_READY)("TC-024: subject_ref table missing from the registry → INTERNAL_ERROR before any insert (no ai_output, no ai_signoff)", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const { legal_mapping: _omit, ...withoutLegal } = DOPAMS_LEGACY_REGISTRY;
    const c = await pool.connect();
    try {
      await expect(
        signOffAndApply(c, withoutLegal, { subjectRef: `legal_mapping:${mappingId}`, principal: principalOf(signer), decision: "CONCUR", basis: GOOD_BASIS, requestId: "tc-024" }),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR", statusCode: 500 });
    } finally {
      c.release();
    }
    expect(await gateRows(query, `legal_mapping:${mappingId}`)).toEqual({ outputs: [], signoffs: [], uses: [] });
  });

  it.skipIf(!DB_READY)("TC-024 startup check: a trg_gate table without a handler, or mapped to NO_LEGACY_STATE → process exits 1; the full registry passes", async () => {
    const exit = vi.fn();
    const log = { error: vi.fn() };
    const { alert: _a, ...missing } = DOPAMS_LEGACY_REGISTRY;
    expect(await startupRegistryCheck(missing, pool, exit, log)).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockClear();
    expect(await startupRegistryCheck({ ...DOPAMS_LEGACY_REGISTRY, unocross_draft: "NO_LEGACY_STATE" }, pool, exit, log)).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockClear();
    expect(await startupRegistryCheck(DOPAMS_LEGACY_REGISTRY, pool, exit, log)).toBe(true);
    expect(exit).not.toHaveBeenCalled();
  });

  it.skipIf(!DB_READY)("same sign-off via the legacy, the generic subject and the generic outputId (kavach queue) routes → identical ai_signoff + legacy state", async () => {
    const alertId = await newAlert(env.unit.unitId);
    const [m1, m2, m3] = [await newMapping(alertId, "AUTO", 0), await newMapping(alertId, "AUTO", 1), await newMapping(alertId, "AUTO", 2)];
    const legacy = await inject(env.app, signer.token, "PATCH", `/api/v1/legal/mappings/${m1}/confirm`, concur());
    expect(legacy.statusCode, legacy.body).toBe(200);
    const dlg = await delegationToken(env.pair, { aud: "dopams", username: signer.username, postings: signer.postings });
    const generic = await inject(env.app, dlg, "POST", `/api/v1/ai-outputs/subjects/${encodeURIComponent(`legal_mapping:${m2}`)}/signoff`, concur());
    expect(generic.statusCode, generic.body).toBe(200);
    // outputId route (what the kavach queue forwards): the row must already be linked — raise via a confirm-less lazy path
    const c = await pool.connect();
    let outputId: string;
    try {
      await c.query("BEGIN");
      outputId = await legalMappingHandler.lazyRaise!(c, m3);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const byId = await inject(env.app, dlg, "POST", `/api/v1/ai-outputs/${outputId}/signoff`, concur());
    expect(byId.statusCode, byId.body).toBe(201);
    const pick = (r: Record<string, any>) => ({ confirmed: r.confirmed, reviewer_status: r.reviewer_status, confirmed_by: r.confirmed_by });
    const states = await Promise.all([m1, m2, m3].map(async (m) => pick(await row("legal_mapping", "mapping_id", m))));
    expect(states[1]).toEqual(states[0]);
    expect(states[2]).toEqual(states[0]);
    const sig = await Promise.all([m1, m2, m3].map(async (m) => (await gateRows(query, `legal_mapping:${m}`)).signoffs.map((s) => ({ d: s.decision, u: s.signer_user_id, r: s.signer_rank_level, n: s.signer_node_path }))));
    expect(sig[1]).toEqual(sig[0]);
    expect(sig[2]).toEqual(sig[0]);
  });
});

describe("§10 gate probes as the runtime login (CAV-B05)", () => {
  it.skipIf(!DB_READY)("as dopams_api: ALTER TABLE … DISABLE TRIGGER denied; INSERT INTO / SELECT FROM ai_output_use denied (42501)", async () => {
    await asRuntimeLogin("dopams", async (c) => {
      const who = await c.query("SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su");
      expect(who.rows[0].su).toBe(false);
      for (const sql of [
        "ALTER TABLE legal_mapping DISABLE TRIGGER trg_gate",
        "ALTER TABLE alert DISABLE TRIGGER ALL",
        "INSERT INTO ai_output_use (output_id, subject_ref) VALUES (gen_random_uuid(), 'probe')",
        "SELECT count(*) FROM ai_output_use",
      ]) {
        await expect(c.query(sql), sql).rejects.toMatchObject({ code: "42501" });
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
      expect(JSON.parse(logged!)).toMatchObject({ level: "error", app: "dopams", action: "signoff.submit", metric: "audit_write_failed_total" });
    } finally {
      spy.mockRestore();
    }
  });
});
