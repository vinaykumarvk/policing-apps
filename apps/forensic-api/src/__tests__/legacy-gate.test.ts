/**
 * TS-FR012-INT-03 (forensic part) — FR-012-legacy §5 F-1..F-7 wrappers over signOffAndApply and the §10 app tests,
 * against a DB with migration ai-signoff/002 (`npm run test:forensic -- legacy-gate`).
 * Acceptance: AT-FR012-27 (forensic AI outputs go through the gate), AT-FR012-29 (forensic part), AT-FR012-30
 * (self / rank / scope), AT-FR012-E06..E08 API side. LLD FR-012-tests: TC-024 (registry), TC-028 (rollback).
 */
import { asRuntimeLogin } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { GOOD_BASIS, PUNCT_BASIS, SHORT_BASIS, createLocalUser, forceExpireOutput, gateRows, inject, posting, ssoSession } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { getClient, pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { raiseLegalMappingOutput, raiseReportOutput } from "../ai-signoff-registry";
import {
  GNT_DISTRICT,
  expectError,
  json,
  newCase,
  newFinding,
  newMapping,
  newReport,
  anyStatute,
  setupFr012,
  sqlError,
  type Fr012Ctx,
} from "./fr012-helpers";

let ctx: Fr012Ctx;
let gntCase: string;
/** findings-free case for the report tests (PUBLISH refuses a case with unreviewed findings) */
let rptCase: string;

beforeAll(async () => {
  if (!DB_READY) return;
  ctx = await setupFr012();
  gntCase = await newCase(ctx.gntUnit.unitId, "fraud cheating scam threat intimidation synthetic narrative");
  rptCase = await newCase(ctx.gntUnit.unitId);
}, 60_000);

afterAll(async () => {
  await ctx?.app.close();
  vi.unstubAllEnvs();
});

const mappingRow = async (id: string) =>
  (await query(`SELECT state_id, confirmed, confirmed_by, approved_by, approved_at, rationale, rejection_reason, statute_id, ai_output_id FROM legal_mapping WHERE mapping_id = $1`, [id])).rows[0];

/** raise (as officer `requestedBy`) + link a LEGAL_SECTION_SUGGESTION for a mapping — pattern A in one transaction */
async function raiseMappingAs(mappingId: string, requestedBy: string): Promise<string> {
  const c = await getClient();
  try {
    await c.query("BEGIN");
    const id = await raiseLegalMappingOutput(c, mappingId, requestedBy);
    await c.query("COMMIT");
    return id;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

describe("F-5 /legal/map raises and links one LEGAL_SECTION_SUGGESTION per AUTO row (AT-FR012-27)", () => {
  it.skipIf(!DB_READY)("each AUTO mapping is linked to a PENDING_REVIEW output requested by system:forensic:legal-mapper", async () => {
    const res = await inject(ctx.app, ctx.supA.token, "POST", "/api/v1/legal/map", { entityType: "forensic_case", entityId: gntCase });
    expect(res.statusCode, res.body).toBe(200);
    const body = json(res);
    expect(body.mappings.length).toBeGreaterThan(0);
    expect(body.outputIds).toHaveLength(body.mappings.length);
    for (const m of body.mappings) {
      const row = await mappingRow(m.mapping_id);
      expect(row.ai_output_id).toBe(m.ai_output_id);
      expect(row.state_id).not.toBe("CONFIRMED");
      const g = await gateRows(query, `legal_mapping:${m.mapping_id}`);
      expect(g.outputs).toEqual([expect.objectContaining({ status: "PENDING_REVIEW", requested_by: "system:forensic:legal-mapper", output_type: "LEGAL_SECTION_SUGGESTION" })]);
      expect(g.signoffs).toHaveLength(0);
    }
  });
});

describe("F-1 / F-2 / F-3 legal mapping sign-offs", () => {
  it.skipIf(!DB_READY)("F-2 approve: raise → sign (other officer, basis) → CONFIRMED in ONE transaction (legacy columns, ai_signoff, ai_output_use)", async () => {
    const id = await newMapping(gntCase);
    const res = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/${id}/approve`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    const body = json(res);
    expect(body.outputStatus).toBe("SIGNED_CONCUR");
    expect(body.signoff).toMatchObject({ decision: "CONCUR", signerRankLevel: 4, signerNodePath: "ap.rng_guntur.dst_2814", basis: GOOD_BASIS });
    const row = await mappingRow(id);
    expect(row).toMatchObject({ state_id: "CONFIRMED", confirmed: true, confirmed_by: ctx.supA.userId, approved_by: ctx.supA.userId, rationale: GOOD_BASIS, ai_output_id: body.outputId });
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.outputs).toEqual([expect.objectContaining({ output_id: body.outputId, status: "SIGNED_CONCUR", requested_by: "system:forensic:legacy-backfill" })]);
    expect(g.signoffs).toEqual([expect.objectContaining({ signer_user_id: ctx.supA.username, decision: "CONCUR" })]);
    expect(g.uses).toEqual([{ output_id: body.outputId, subject_ref: `legal_mapping:${id}` }]);
  });

  it.skipIf(!DB_READY)("F-1 /confirm goes through the gate and sets state_id CONFIRMED (one confirmed meaning)", async () => {
    const id = await newMapping(gntCase);
    const res = await inject(ctx.app, ctx.supB.token, "PATCH", `/api/v1/legal/mappings/${id}/confirm`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    expect(await mappingRow(id)).toMatchObject({ state_id: "CONFIRMED", confirmed: true, approved_by: ctx.supB.userId });
    expect((await gateRows(query, `legal_mapping:${id}`)).uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("old one-click calls (no decision / basis) → 400 VALIDATION_ERROR, row unchanged", async () => {
    const id = await newMapping(gntCase);
    const before = await mappingRow(id);
    expectError(await inject(ctx.app, ctx.supA.token, "PATCH", `/api/v1/legal/mappings/${id}/confirm`), 400, "VALIDATION_ERROR");
    expectError(await inject(ctx.app, ctx.supA.token, "PATCH", `/api/v1/legal/mappings/${id}/confirm`, {}), 400, "VALIDATION_ERROR");
    expectError(await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/${id}/approve`, { rationale: "looks right" }), 400, "VALIDATION_ERROR");
    expectError(await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/${id}/reject`, { reason: "wrong section" }), 400, "VALIDATION_ERROR");
    expect(await mappingRow(id)).toEqual(before);
    expect((await gateRows(query, `legal_mapping:${id}`)).outputs).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("basis missing / 19 chars / 4001 chars → 400 VALIDATION_ERROR; ≥ 20 chars of punctuation/digits → 400 AI_SIGNOFF_BASIS_INVALID; nothing written", async () => {
    const id = await newMapping(gntCase);
    const url = `/api/v1/legal/mappings/${id}/approve`;
    expectError(await inject(ctx.app, ctx.supA.token, "POST", url, { decision: "CONCUR" }), 400, "VALIDATION_ERROR");
    expectError(await inject(ctx.app, ctx.supA.token, "POST", url, { decision: "CONCUR", basis: SHORT_BASIS }), 400, "VALIDATION_ERROR");
    expectError(await inject(ctx.app, ctx.supA.token, "POST", url, { decision: "CONCUR", basis: "word ".repeat(801) }), 400, "VALIDATION_ERROR");
    expectError(await inject(ctx.app, ctx.supA.token, "POST", url, { decision: "APPROVE", basis: GOOD_BASIS }), 400, "VALIDATION_ERROR");
    expectError(await inject(ctx.app, ctx.supA.token, "POST", url, { decision: "CONCUR", basis: PUNCT_BASIS }), 400, "AI_SIGNOFF_BASIS_INVALID");
    expect(await mappingRow(id)).toMatchObject({ state_id: "SUGGESTED", confirmed: false, ai_output_id: null });
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.signoffs).toHaveLength(0);
    expect(g.uses).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("body never carries rank, node or time: extra fields → 400 VALIDATION_ERROR", async () => {
    const id = await newMapping(gntCase);
    for (const extra of [{ signerRank: "DGP" }, { signerNodePath: "ap" }, { signedAt: "2020-01-01T00:00:00Z" }]) {
      expectError(
        await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/${id}/approve`, { decision: "CONCUR", basis: GOOD_BASIS, ...extra }),
        400,
        "VALIDATION_ERROR",
      );
    }
  });

  it.skipIf(!DB_READY)("AT-FR012-30: requester → 403 AI_SIGNOFF_SELF; below-minimum rank in scope → 403 AI_SIGNOFF_RANK; Krishna SP → 403 AI_SIGNOFF_OUT_OF_SCOPE; no rows", async () => {
    const id = await newMapping(gntCase);
    const outputId = await raiseMappingAs(id, ctx.supA.username);
    const url = `/api/v1/legal/mappings/${id}/approve`;
    expectError(await inject(ctx.app, ctx.supA.token, "POST", url, { decision: "CONCUR", basis: GOOD_BASIS }), 403, "AI_SIGNOFF_SELF");
    expectError(await inject(ctx.app, ctx.sho.token, "POST", url, { decision: "CONCUR", basis: GOOD_BASIS }), 403, "AI_SIGNOFF_RANK");
    expectError(await inject(ctx.app, ctx.krs.token, "POST", url, { decision: "CONCUR", basis: GOOD_BASIS }), 403, "AI_SIGNOFF_OUT_OF_SCOPE");
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.outputs).toEqual([expect.objectContaining({ output_id: outputId, status: "PENDING_REVIEW" })]);
    expect(g.signoffs).toHaveLength(0);
    expect(await mappingRow(id)).toMatchObject({ state_id: "SUGGESTED", confirmed: false });
  });

  it.skipIf(!DB_READY)("F-3 reject: REJECT sign-off + legacy reject (rejection_reason = basis); ai_output_id kept; not approvable afterwards", async () => {
    const id = await newMapping(gntCase);
    const res = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/${id}/reject`, { decision: "REJECT", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    const body = json(res);
    expect(body.outputStatus).toBe("REJECTED");
    const row = await mappingRow(id);
    expect(row).toMatchObject({ state_id: "REJECTED", rejection_reason: GOOD_BASIS, confirmed: false, ai_output_id: body.outputId });
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.signoffs).toEqual([expect.objectContaining({ decision: "REJECT" })]);
    expect(g.uses).toHaveLength(0);
    // the rejected output can never approve the row
    expect(await sqlError(`UPDATE legal_mapping SET confirmed = true WHERE mapping_id = $1`, [id])).toBe("AI_GATE_SIGNOFF_REQUIRED");
    expectError(await inject(ctx.app, ctx.supB.token, "POST", `/api/v1/legal/mappings/${id}/approve`, { decision: "CONCUR", basis: GOOD_BASIS }), 409, "AI_SIGNOFF_NOT_PENDING");
    // the reject endpoint accepts only REJECT
    const id2 = await newMapping(gntCase);
    expectError(await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/${id2}/reject`, { decision: "CONCUR", basis: GOOD_BASIS }), 400, "VALIDATION_ERROR");
  });

  it.skipIf(!DB_READY)("MODIFY (LLD §5.1): one replacement statute is applied with the confirmation (SIGNED_MODIFIED)", async () => {
    const id = await newMapping(gntCase, "AUTO", 2);
    const replacement = await anyStatute(3);
    const res = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/${id}/approve`, {
      decision: "MODIFY",
      basis: GOOD_BASIS,
      modifiedPayload: { statuteId: replacement },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(json(res).outputStatus).toBe("SIGNED_MODIFIED");
    expect(await mappingRow(id)).toMatchObject({ state_id: "CONFIRMED", statute_id: replacement });
    // MODIFY without a payload → AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED
    const id2 = await newMapping(gntCase);
    const r2 = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/${id2}/approve`, { decision: "MODIFY", basis: GOOD_BASIS });
    expect(json(r2).error, r2.body).toBe("AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED");
  });

  it.skipIf(!DB_READY)("manual mappings stay ungated (F-4); a MANUAL row cannot be 'signed' (409 CONFLICT)", async () => {
    // own case: since security review S-01 a manual mapping duplicating a PENDING AI suggestion is refused (409), and
    // other cases in this file leave AI suggestions pending on the shared Guntur case
    const manualCase = await newCase(ctx.gntUnit.unitId, "F-4 manual mapping case");
    const statute = await anyStatute(5);
    const res = await inject(ctx.app, ctx.supA.token, "POST", "/api/v1/legal/mappings", { entityType: "forensic_case", entityId: manualCase, statuteId: statute });
    expect(res.statusCode, res.body).toBe(201);
    const mid = json(res).mapping_id;
    expect((await gateRows(query, `legal_mapping:${mid}`)).outputs).toHaveLength(0);
    const manual = await newMapping(gntCase, "MANUAL", 6);
    expectError(await inject(ctx.app, ctx.supA.token, "PATCH", `/api/v1/legal/mappings/${manual}/confirm`, { decision: "CONCUR", basis: GOOD_BASIS }), 409, "CONFLICT");
  });

  it.skipIf(!DB_READY)("security review S-01: a pending AI suggestion cannot be copied as a MANUAL mapping (409 CONFLICT); a role without legal authority → 403 FORBIDDEN", async () => {
    const caseId = await newCase(ctx.gntUnit.unitId, "S-01 manual copy probe");
    const statute = await anyStatute(7);
    const ai = await newMapping(caseId, "AUTO", 7);
    const copy = await inject(ctx.app, ctx.supA.token, "POST", "/api/v1/legal/mappings", { entityType: "forensic_case", entityId: caseId, statuteId: statute });
    expectError(copy, 409, "CONFLICT");
    expect((await query(`SELECT count(*)::int AS n FROM legal_mapping WHERE entity_id = $1 AND mapping_source = 'MANUAL'`, [caseId])).rows[0].n).toBe(0);
    const analyst = await createLocalUser(query, { prefix: "p12-s01-analyst", roleKeys: ["FORENSIC_ANALYST"] });
    const analystToken = await ssoSession(ctx.app, ctx.pair, { appId: "forensic", query, username: analyst.username, postings: [posting(GNT_DISTRICT, 4)] });
    expectError(await inject(ctx.app, analystToken, "POST", "/api/v1/legal/mappings", { entityType: "forensic_case", entityId: caseId, statuteId: await anyStatute(8) }), 403, "FORBIDDEN");
    // after the AI suggestion is rejected through the gate, an officer may add the statute manually
    const rej = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/${ai}/reject`, { decision: "REJECT", basis: GOOD_BASIS });
    expect(rej.statusCode, rej.body).toBe(200);
    const after = await inject(ctx.app, ctx.supA.token, "POST", "/api/v1/legal/mappings", { entityType: "forensic_case", entityId: caseId, statuteId: statute });
    expect(after.statusCode, after.body).toBe(201);
  });

  it.skipIf(!DB_READY)("security repair P12-R2: manual add — entity type matched case-insensitively (409 on a pending AI row), unknown type → 400, missing / out-of-jurisdiction entity → 404", async () => {
    const caseId = await newCase(ctx.gntUnit.unitId, "P12-R2 manual alias probe");
    const statute = await anyStatute(9);
    await newMapping(caseId, "AUTO", 9);
    const copy = await inject(ctx.app, ctx.supA.token, "POST", "/api/v1/legal/mappings", { entityType: " Forensic_Case ", entityId: caseId, statuteId: statute });
    expectError(copy, 409, "CONFLICT");
    expectError(await inject(ctx.app, ctx.supA.token, "POST", "/api/v1/legal/mappings", { entityType: "case", entityId: caseId, statuteId: statute }), 400, "UNKNOWN_ENTITY_TYPE");
    expect((await inject(ctx.app, ctx.supA.token, "POST", "/api/v1/legal/mappings", { entityType: "forensic_case", entityId: "00000000-0000-4000-8000-000000000001", statuteId: statute })).statusCode).toBe(404);
    expect((await inject(ctx.app, ctx.krs.token, "POST", "/api/v1/legal/mappings", { entityType: "forensic_case", entityId: caseId, statuteId: await anyStatute(10) })).statusCode).toBe(404);
    expect((await query(`SELECT count(*)::int AS n FROM legal_mapping WHERE entity_id = $1 AND mapping_source = 'MANUAL'`, [caseId])).rows[0].n).toBe(0);
    const ok = await inject(ctx.app, ctx.supA.token, "POST", "/api/v1/legal/mappings", { entityType: "FORENSIC_CASE", entityId: caseId, statuteId: await anyStatute(10) });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(json(ok).entity_type).toBe("forensic_case");
  });

  it.skipIf(!DB_READY)("DB gate: entering CONFIRMED (or the approved_by stamp alone) on an AI row without a signed output → AI_GATE_SIGNOFF_REQUIRED; AUTO→MANUAL relabel → AI_GATE_ORIGIN_ONE_WAY", async () => {
    const id = await newMapping(gntCase);
    expect(await sqlError(`UPDATE legal_mapping SET state_id = 'CONFIRMED' WHERE mapping_id = $1`, [id])).toBe("AI_GATE_SIGNOFF_REQUIRED");
    expect(await sqlError(`UPDATE legal_mapping SET approved_by = $2 WHERE mapping_id = $1`, [id, ctx.supA.userId])).toBe("AI_GATE_SIGNOFF_REQUIRED");
    expect(await sqlError(`UPDATE legal_mapping SET mapping_source = 'MANUAL' WHERE mapping_id = $1`, [id])).toBe("AI_GATE_ORIGIN_ONE_WAY");
  });

  it.skipIf(!DB_READY)("concurrent double approve of the same output: exactly one 200, the other 409 AI_SIGNOFF_NOT_PENDING", async () => {
    const id = await newMapping(gntCase);
    await raiseMappingAs(id, "system:forensic:legal-mapper");
    const body = { decision: "CONCUR", basis: GOOD_BASIS };
    const [a, b] = await Promise.all([
      inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/${id}/approve`, body),
      inject(ctx.app, ctx.supB.token, "POST", `/api/v1/legal/mappings/${id}/approve`, body),
    ]);
    const codes = [a, b].map((r) => r.statusCode).sort();
    expect(codes, `${a.body} | ${b.body}`).toEqual([200, 409]);
    expect(json(a.statusCode === 409 ? a : b).error).toBe("AI_SIGNOFF_NOT_PENDING");
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.signoffs).toHaveLength(1);
    expect(g.uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("unknown mapping → 404", async () => {
    const res = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/00000000-0000-4000-8000-000000000000/approve`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode).toBe(404);
  });
});

describe("F-6 finding transitions", () => {
  it.skipIf(!DB_READY)("CONFIRM_UNREV with CONCUR → CONFIRMED through the gate (RISK_FLAG); old call without decision → 400", async () => {
    const id = await newFinding(gntCase);
    expectError(await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/findings/${id}/transition`, { transitionId: "CONFIRM_UNREV" }), 400, "VALIDATION_ERROR");
    const res = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/findings/${id}/transition`, { transitionId: "CONFIRM_UNREV", decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    const st = (await query(`SELECT state_id, ai_output_id FROM ai_finding WHERE finding_id = $1`, [id])).rows[0];
    expect(st).toMatchObject({ state_id: "CONFIRMED", ai_output_id: json(res).outputId });
    const g = await gateRows(query, `ai_finding:${id}`);
    expect(g.outputs).toEqual([expect.objectContaining({ output_type: "RISK_FLAG", status: "SIGNED_CONCUR" })]);
    expect(g.uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("a person/entity link finding raises SUSPECT_LINK; ESCALATE_UNREV escalates it", async () => {
    const id = await newFinding(gntCase, "PERSON_LINK");
    const res = await inject(ctx.app, ctx.supB.token, "POST", `/api/v1/findings/${id}/transition`, { transitionId: "ESCALATE_UNREV", decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    expect((await query(`SELECT state_id FROM ai_finding WHERE finding_id = $1`, [id])).rows[0].state_id).toBe("ESCALATED");
    expect((await gateRows(query, `ai_finding:${id}`)).outputs).toEqual([expect.objectContaining({ output_type: "SUSPECT_LINK" })]);
  });

  it.skipIf(!DB_READY)("FALSE_POSITIVE = REJECT sign-off (not gated); NEEDS_REVIEW needs no decision; decision/transition mismatch → 400; MODIFY → AI_SIGNOFF_MODIFY_NOT_ALLOWED", async () => {
    const fp = await newFinding(gntCase);
    const r1 = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/findings/${fp}/transition`, { transitionId: "REJECT_FP_UNREV", decision: "REJECT", basis: GOOD_BASIS });
    expect(r1.statusCode, r1.body).toBe(200);
    expect((await query(`SELECT state_id FROM ai_finding WHERE finding_id = $1`, [fp])).rows[0].state_id).toBe("FALSE_POSITIVE");
    expect((await gateRows(query, `ai_finding:${fp}`)).signoffs).toEqual([expect.objectContaining({ decision: "REJECT" })]);

    const nr = await newFinding(gntCase);
    const r2 = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/findings/${nr}/transition`, { transitionId: "MARK_REVIEW" });
    expect(r2.statusCode, r2.body).toBe(200);
    expect((await gateRows(query, `ai_finding:${nr}`)).outputs).toHaveLength(0);

    expectError(await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/findings/${nr}/transition`, { transitionId: "REJECT_FP_REVIEW", decision: "CONCUR", basis: GOOD_BASIS }), 400, "VALIDATION_ERROR");
    const r3 = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/findings/${nr}/transition`, { transitionId: "CONFIRM_REVIEW", decision: "MODIFY", basis: GOOD_BASIS, modifiedPayload: { riskScore: 1 } });
    expect(json(r3).error, r3.body).toBe("AI_SIGNOFF_MODIFY_NOT_ALLOWED");
    expect((await query(`SELECT state_id FROM ai_finding WHERE finding_id = $1`, [nr])).rows[0].state_id).toBe("NEEDS_REVIEW");
  });

  it.skipIf(!DB_READY)("DB gate: CONFIRMED without a signed output → AI_GATE_SIGNOFF_REQUIRED; FALSE_POSITIVE is not gated", async () => {
    const id = await newFinding(gntCase);
    expect(await sqlError(`UPDATE ai_finding SET state_id = 'CONFIRMED' WHERE finding_id = $1`, [id])).toBe("AI_GATE_SIGNOFF_REQUIRED");
    expect(await sqlError(`UPDATE ai_finding SET state_id = 'FALSE_POSITIVE' WHERE finding_id = $1`, [id])).toBe("OK");
  });
});

describe("F-7 report transitions", () => {
  it.skipIf(!DB_READY)("AI-assisted APPROVE: old call → 400; CONCUR → stamp + link + APPROVED in one transaction; PUBLISH keeps the step-up (403 STEP_UP_REQUIRED)", async () => {
    const id = await newReport(rptCase, true);
    expectError(await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/reports/${id}/transition`, { transitionId: "APPROVE" }), 400, "VALIDATION_ERROR");
    expectError(await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/reports/${id}/transition`, { transitionId: "APPROVE", decision: "REJECT", basis: GOOD_BASIS }), 400, "VALIDATION_ERROR");
    const res = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/reports/${id}/transition`, { transitionId: "APPROVE", decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    const row = (await query(`SELECT state_id, approved_by, approved_at, ai_output_id FROM report WHERE report_id = $1`, [id])).rows[0];
    expect(row).toMatchObject({ state_id: "APPROVED", approved_by: ctx.supA.userId, ai_output_id: json(res).outputId });
    expect(row.approved_at).toBeTruthy();
    expect((await gateRows(query, `report:${id}`)).uses).toHaveLength(1);
    // PC-001: the publish step-up check stays ahead of everything; an approved AI report needs no new sign-off to publish
    const publish = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/reports/${id}/transition`, { transitionId: "PUBLISH" });
    expect(publish.statusCode, publish.body).toBe(403);
    expect(json(publish).error.code, publish.body).toBe("STEP_UP_REQUIRED");
    // published_at alone is not an approval event: publishing the approved version consumes nothing
    expect(await sqlError(`UPDATE report SET state_id = 'PUBLISHED', published_at = now() WHERE report_id = $1`, [id])).toBe("OK");
    expect((await gateRows(query, `report:${id}`)).uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("AI-assisted REJECT is a REJECT sign-off; non-AI reports keep the one-click APPROVE (stamp + transition together)", async () => {
    const ai = await newReport(rptCase, true);
    const r1 = await inject(ctx.app, ctx.supB.token, "POST", `/api/v1/reports/${ai}/transition`, { transitionId: "REJECT", decision: "REJECT", basis: GOOD_BASIS });
    expect(r1.statusCode, r1.body).toBe(200);
    expect((await query(`SELECT state_id FROM report WHERE report_id = $1`, [ai])).rows[0].state_id).toBe("REJECTED");
    const plain = await newReport(rptCase, false);
    const r2 = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/reports/${plain}/transition`, { transitionId: "APPROVE" });
    expect(r2.statusCode, r2.body).toBe(200);
    const row = (await query(`SELECT state_id, approved_by, ai_output_id FROM report WHERE report_id = $1`, [plain])).rows[0];
    expect(row).toMatchObject({ state_id: "APPROVED", approved_by: ctx.supA.userId, ai_output_id: null });
    // a failed transition leaves no stamp (one transaction)
    const draft = await newReport(rptCase, false, "DRAFT");
    const r3 = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/reports/${draft}/transition`, { transitionId: "APPROVE" });
    expect(r3.statusCode).toBe(409);
    expect((await query(`SELECT approved_at FROM report WHERE report_id = $1`, [draft])).rows[0].approved_at).toBeNull();
  });

  it.skipIf(!DB_READY)("security review S-04 (API-LEG-016): POST /reports carries only a generated draft the CALLER requested; another officer's draft → 404", async () => {
    const caseId = await newCase(ctx.gntUnit.unitId, "S-04 draft adoption probe");
    const out = (
      await query(
        `INSERT INTO ai_output (app, output_type, subject_ref, node_path, payload, model_ref, requested_by)
         VALUES ('forensic', 'DRAFTED_DOCUMENT', NULL, $1::ltree, '{"contentHash":"x"}', 'stub@1', $2) RETURNING output_id`,
        [GNT_DISTRICT, ctx.supA.username],
      )
    ).rows[0].output_id as string;
    expectError(await inject(ctx.app, ctx.supB.token, "POST", "/api/v1/reports", { caseId, title: "S-04 other officer", outputId: out }), 404, "NOT_FOUND");
    expect((await query(`SELECT subject_ref FROM ai_output WHERE output_id = $1`, [out])).rows[0].subject_ref).toBeNull();
    const own = await inject(ctx.app, ctx.supA.token, "POST", "/api/v1/reports", { caseId, title: "S-04 own draft", outputId: out });
    expect(own.statusCode, own.body).toBe(201);
  });

  it.skipIf(!DB_READY)("security repair P12-R1: after the requester's draft output EXPIRES, the requester's APPROVE re-raises AS the requester → 403 AI_SIGNOFF_SELF; another officer signs (S-04 intent kept)", async () => {
    const id = await newReport(rptCase, true);
    const c = await getClient();
    let first: string;
    try {
      await c.query("BEGIN");
      first = await raiseReportOutput(c, id, ctx.supA.username);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
    await forceExpireOutput(pool, first!);
    const approve = { transitionId: "APPROVE", decision: "CONCUR", basis: GOOD_BASIS };
    expectError(await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/reports/${id}/transition`, approve), 403, "AI_SIGNOFF_SELF");
    expect((await query(`SELECT state_id, approved_at FROM report WHERE report_id = $1`, [id])).rows[0]).toMatchObject({ state_id: "PENDING_APPROVAL", approved_at: null });
    expect((await gateRows(query, `report:${id}`)).signoffs).toHaveLength(0);
    const ok = await inject(ctx.app, ctx.supB.token, "POST", `/api/v1/reports/${id}/transition`, approve);
    expect(ok.statusCode, ok.body).toBe(200);
    const g = await gateRows(query, `report:${id}`);
    expect(g.outputs.map((o: { requested_by: string }) => o.requested_by)).toEqual([ctx.supA.username.toLowerCase(), ctx.supA.username.toLowerCase()]);
    expect(g.signoffs).toEqual([expect.objectContaining({ signer_user_id: ctx.supB.username.toLowerCase() })]);
  });

  it.skipIf(!DB_READY)("security repair P12-R1: a lazily raised report output carries the report's author (created_by) — the author cannot sign it", async () => {
    const id = await newReport(rptCase, true);
    await query(`UPDATE report SET created_by = $2 WHERE report_id = $1`, [id, ctx.supA.userId]);
    const approve = { transitionId: "APPROVE", decision: "CONCUR", basis: GOOD_BASIS };
    expectError(await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/reports/${id}/transition`, approve), 403, "AI_SIGNOFF_SELF");
    const ok = await inject(ctx.app, ctx.supB.token, "POST", `/api/v1/reports/${id}/transition`, approve);
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it.skipIf(!DB_READY)("contentHash mismatch (content edited after the output was raised) → 409 CONFLICT, nothing signed", async () => {
    const id = await newReport(rptCase, true);
    const c = await getClient();
    try {
      await c.query("BEGIN");
      await raiseReportOutput(c, id, "system:forensic:report-drafter");
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    await query(`UPDATE report SET content_jsonb = '{"summary":"edited after raise"}' WHERE report_id = $1`, [id]);
    expectError(await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/reports/${id}/transition`, { transitionId: "APPROVE", decision: "CONCUR", basis: GOOD_BASIS }), 409, "CONFLICT");
    expect((await gateRows(query, `report:${id}`)).signoffs).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("T-LG-10 re-approval: publish → NEW_VERSION_PUB → edit → raise unlinked → sign by another officer → re-approve swaps ai_output_id + re-stamps approved_at; a swap outside an approval event → AI_GATE_LINK_FROZEN", async () => {
    const id = await newReport(rptCase, true);
    const v1 = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/reports/${id}/transition`, { transitionId: "APPROVE", decision: "CONCUR", basis: GOOD_BASIS });
    expect(v1.statusCode, v1.body).toBe(200);
    const v1Output = json(v1).outputId;
    const v1Row = (await query(`SELECT approved_at FROM report WHERE report_id = $1`, [id])).rows[0];
    // publish (approved version, not an approval event) and NEW_VERSION_PUB (stamps kept → row stays "approved")
    expect(await sqlError(`UPDATE report SET state_id = 'PUBLISHED', published_at = now() WHERE report_id = $1`, [id])).toBe("OK");
    expect(await sqlError(`UPDATE report SET state_id = 'DRAFT', version_number = version_number + 1, content_jsonb = '{"summary":"version 2"}' WHERE report_id = $1`, [id])).toBe("OK");
    // raise the new version's output WITHOUT linking (row approved by retained stamps), then try to link it outside an approval event
    const c = await getClient();
    let v2Raised: string;
    try {
      await c.query("BEGIN");
      v2Raised = await raiseReportOutput(c, id, "system:forensic:report-drafter");
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    expect((await query(`SELECT ai_output_id FROM report WHERE report_id = $1`, [id])).rows[0].ai_output_id).toBe(v1Output);
    expect(await sqlError(`UPDATE report SET ai_output_id = $2 WHERE report_id = $1`, [id, v2Raised!])).toBe("AI_GATE_LINK_FROZEN");
    expect(await sqlError(`UPDATE report SET state_id = 'PENDING_APPROVAL' WHERE report_id = $1`, [id])).toBe("OK");
    // re-entering APPROVED without a fresh sign-off is refused (the v1 output is consumed)
    expect(await sqlError(`UPDATE report SET state_id = 'APPROVED' WHERE report_id = $1`, [id])).toBe("AI_GATE_OUTPUT_CONSUMED");
    // re-approve through the wrapper: another officer signs the new version's output; the registry swaps + re-stamps
    const v2 = await inject(ctx.app, ctx.supB.token, "POST", `/api/v1/reports/${id}/transition`, { transitionId: "APPROVE", decision: "CONCUR", basis: GOOD_BASIS });
    expect(v2.statusCode, v2.body).toBe(200);
    expect(json(v2).outputId).toBe(v2Raised!);
    const row = (await query(`SELECT state_id, approved_by, approved_at, ai_output_id FROM report WHERE report_id = $1`, [id])).rows[0];
    expect(row).toMatchObject({ state_id: "APPROVED", approved_by: ctx.supB.userId, ai_output_id: v2Raised! });
    expect(new Date(row.approved_at).getTime()).toBeGreaterThan(new Date(v1Row.approved_at).getTime());
    const uses = (await gateRows(query, `report:${id}`)).uses.map((u: { output_id: string }) => u.output_id).sort();
    expect(uses).toEqual([v1Output, v2Raised!].sort());
    // swapping back to the consumed v1 output, even with a re-stamp, is refused
    expect(await sqlError(`UPDATE report SET ai_output_id = $2, approved_at = now() WHERE report_id = $1`, [id, v1Output])).toBe("AI_GATE_OUTPUT_CONSUMED");
  });
});

describe("TS-FR012-INT-03 cross-cutting", () => {
  it.skipIf(!DB_READY)("a service / system principal can never create a sign-off (AMB-17): 403 FORBIDDEN, nothing written", async () => {
    const { createLocalUser, ssoSession, posting } = await import("../../../../packages/ai-signoff/src/testing/domain-fixtures");
    const svc = await createLocalUser(query, { prefix: "svc_p12", roleKeys: ["SUPERVISOR", "LEGAL_ADVISOR"] });
    const token = await ssoSession(ctx.app, ctx.pair, { appId: "forensic", query, username: svc.username, postings: [posting("ap.rng_guntur.dst_2814")] });
    const id = await newMapping(gntCase);
    expectError(await inject(ctx.app, token, "POST", `/api/v1/legal/mappings/${id}/approve`, { decision: "CONCUR", basis: GOOD_BASIS }), 403, "FORBIDDEN");
    expect((await gateRows(query, `legal_mapping:${id}`)).outputs).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("gate probes as the runtime login forensic_api (CAV-B05): DISABLE TRIGGER denied; INSERT INTO ai_output_use denied (42501)", async () => {
    await asRuntimeLogin("forensic", async (c) => {
      const codeOf = async (sql: string) => c.query(sql).then(() => "OK", (e: { code?: string }) => String(e.code));
      expect(await codeOf("ALTER TABLE legal_mapping DISABLE TRIGGER trg_gate")).toBe("42501");
      expect(await codeOf("ALTER TABLE report DISABLE TRIGGER trg_gate")).toBe("42501");
      expect(await codeOf("INSERT INTO ai_output_use (output_id, subject_ref) VALUES (gen_random_uuid(), 'p12-probe')")).toBe("42501");
      expect(await codeOf("SELECT count(*) FROM ai_output_use")).toBe("42501");
    });
  });

  it.skipIf(!DB_READY)("FR-012-legacy §10 SQL invariants return 0 after the app tests", async () => {
    const inv1 = await query(
      `SELECT count(*)::int AS n FROM legal_mapping lm
        WHERE lm.mapping_source IS DISTINCT FROM 'MANUAL' AND lm.confirmed AND lm.confirmed_at > '-infinity'::timestamptz
          AND NOT EXISTS (SELECT 1 FROM ai_output o JOIN ai_output_use u USING (output_id)
                           WHERE o.output_id = lm.ai_output_id AND o.subject_ref = 'legal_mapping:' || lm.mapping_id
                             AND ai_output_is_usable(o.output_id))`,
    );
    const inv2 = await query(`SELECT count(*)::int AS n FROM ai_output_use u JOIN ai_output o USING (output_id) WHERE o.subject_ref IS DISTINCT FROM u.subject_ref`);
    expect(inv1.rows[0].n).toBe(0);
    expect(inv2.rows[0].n).toBe(0);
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
      expect(JSON.parse(logged!)).toMatchObject({ level: "error", app: "forensic", action: "signoff.submit", metric: "audit_write_failed_total" });
    } finally {
      spy.mockRestore();
    }
  });
});
