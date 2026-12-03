/**
 * TS-FR012-INT-04 (forensic, `npm run test:forensic -- subject-signoff`): API-SIGN-006
 * POST /api/v1/ai-outputs/subjects/{subjectRef}/signoff on an unlinked AI row raises + links + signs + applies the
 * legacy state in ONE transaction (requested_by system:forensic:legacy-backfill); a table without a registry handler
 * → 500 INTERNAL_ERROR with nothing written; out-of-jurisdiction subject → 404 (invisible).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GOOD_BASIS, PUNCT_BASIS, delegationToken, gateRows, inject, posting } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";
import { GNT_DISTRICT, KRS_DISTRICT, expectError, json, newCase, newFinding, newMapping, setupFr012, type Fr012Ctx } from "./fr012-helpers";

let ctx: Fr012Ctx;
let caseId: string;

beforeAll(async () => {
  if (!DB_READY) return;
  ctx = await setupFr012();
  caseId = await newCase(ctx.gntUnit.unitId);
}, 60_000);

afterAll(async () => {
  await ctx?.app.close();
  vi.unstubAllEnvs();
});

const url = (subjectRef: string) => `/api/v1/ai-outputs/subjects/${encodeURIComponent(subjectRef)}/signoff`;
const gntDlg = () => delegationToken(ctx.pair, { aud: "forensic", username: ctx.supA.username, postings: [posting(GNT_DISTRICT)] });

describe("API-SIGN-006 sign an unlinked legacy row by subject (forensic)", () => {
  it.skipIf(!DB_READY)("unlinked AI legal mapping: lazy raise + link + sign + CONFIRMED in one transaction", async () => {
    const id = await newMapping(caseId);
    const res = await inject(ctx.app, await gntDlg(), "POST", url(`legal_mapping:${id}`), { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    const body = json(res);
    expect(body).toMatchObject({ outputStatus: "SIGNED_CONCUR", legacyState: expect.objectContaining({ state_id: "CONFIRMED" }) });
    const row = (await query(`SELECT state_id, confirmed, ai_output_id FROM legal_mapping WHERE mapping_id = $1`, [id])).rows[0];
    expect(row).toMatchObject({ state_id: "CONFIRMED", confirmed: true, ai_output_id: body.outputId });
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.outputs).toEqual([expect.objectContaining({ output_id: body.outputId, requested_by: "system:forensic:legacy-backfill", status: "SIGNED_CONCUR" })]);
    expect(g.signoffs).toHaveLength(1);
    expect(g.uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("an AI finding transition by subject (extra transition data is the wrapper's; the generic route has none) is refused and leaves nothing behind", async () => {
    const id = await newFinding(caseId);
    const res = await inject(ctx.app, await gntDlg(), "POST", url(`ai_finding:${id}`), { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode).toBe(400);
    const g = await gateRows(query, `ai_finding:${id}`);
    expect(g.outputs).toHaveLength(0);
    expect(g.signoffs).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("on any failure none of raise / link / sign / legacy effect exist (DB word rule → AI_SIGNOFF_BASIS_INVALID)", async () => {
    const id = await newMapping(caseId);
    expectError(await inject(ctx.app, await gntDlg(), "POST", url(`legal_mapping:${id}`), { decision: "CONCUR", basis: PUNCT_BASIS }), 400, "AI_SIGNOFF_BASIS_INVALID");
    expect((await gateRows(query, `legal_mapping:${id}`)).outputs).toHaveLength(0);
    expect((await query(`SELECT ai_output_id, state_id FROM legal_mapping WHERE mapping_id = $1`, [id])).rows[0]).toEqual({ ai_output_id: null, state_id: "SUGGESTED" });
  });

  it.skipIf(!DB_READY)("subject table without a registry handler → 500 INTERNAL_ERROR, nothing written", async () => {
    const res = await inject(ctx.app, await gntDlg(), "POST", url(`forensic_case:${caseId}`), { decision: "CONCUR", basis: GOOD_BASIS });
    expectError(res, 500, "INTERNAL_ERROR");
    const g = await gateRows(query, `forensic_case:${caseId}`);
    expect(g.outputs).toHaveLength(0);
    expect(g.signoffs).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("a subject outside the caller's jurisdiction is invisible (404); a malformed subjectRef → 400", async () => {
    const krsCase = await newCase(ctx.krsUnit.unitId);
    const id = await newMapping(krsCase);
    const res = await inject(ctx.app, await gntDlg(), "POST", url(`legal_mapping:${id}`), { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(404);
    expect((await gateRows(query, `legal_mapping:${id}`)).signoffs).toHaveLength(0);
    const krsDlg = await delegationToken(ctx.pair, { aud: "forensic", username: ctx.krs.username, postings: [posting(KRS_DISTRICT)] });
    expect((await inject(ctx.app, krsDlg, "POST", url("legal_mapping:not-a-uuid"), { decision: "CONCUR", basis: GOOD_BASIS })).statusCode).toBe(400);
  });
});
