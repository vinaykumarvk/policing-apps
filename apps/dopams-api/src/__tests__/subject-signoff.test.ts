// TS-FR012-INT-04 (dopams part; `npm run test:dopams -- subject-signoff`): POST /api/v1/ai-outputs/subjects/{subjectRef}/signoff
// (API-SIGN-006) on an unlinked AI row raises + links + signs + applies the legacy state in ONE transaction; a table
// without a registry handler → 500 INTERNAL_ERROR with nothing written (FR-012-legacy §4.2 steps 2–3; AT-FR012-31).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { PUNCT_BASIS, gateRows } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";
import { DISTRICT, OTHER_DISTRICT, body, concur, delegationToken, inject, newAlert, newMapping, posting, row, setupFr012, type Fr012Env, type Officer } from "./fr012-fixtures";

let env: Fr012Env;
let officer: Officer;
let dlg: string;

beforeAll(async () => {
  if (!DB_READY) return;
  env = await setupFr012();
  officer = await env.officer("subj-sig", ["SUPERVISORY_OFFICER"], [posting(DISTRICT, 4)]);
  dlg = await delegationToken(env.pair, { aud: "dopams", username: officer.username, postings: officer.postings });
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

const url = (ref: string) => `/api/v1/ai-outputs/subjects/${encodeURIComponent(ref)}/signoff`;

describe("TS-FR012-INT-04 dopams subject sign-off", () => {
  it.skipIf(!DB_READY)("unlinked AUTO legal_mapping: lazyRaise (system:dopams:legacy-backfill) + link + sign + confirm commit together", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    expect((await row("legal_mapping", "mapping_id", mappingId)).ai_output_id).toBeNull();
    const res = await inject(env.app, dlg, "POST", url(`legal_mapping:${mappingId}`), concur());
    expect(res.statusCode, res.body).toBe(200);
    const b = body(res);
    expect(b).toMatchObject({ outputStatus: "SIGNED_CONCUR", legacyState: { confirmed: true, reviewer_status: "APPROVED" } });
    const m = await row("legal_mapping", "mapping_id", mappingId);
    expect(m.ai_output_id).toBe(b.outputId);
    const g = await gateRows(query, `legal_mapping:${mappingId}`);
    expect(g.outputs).toEqual([expect.objectContaining({ output_id: b.outputId, requested_by: "system:dopams:legacy-backfill", status: "SIGNED_CONCUR" })]);
    expect(g.signoffs).toHaveLength(1);
    expect(g.uses).toEqual([{ output_id: b.outputId, subject_ref: `legal_mapping:${mappingId}` }]);
  });

  it.skipIf(!DB_READY)("on any failure none of them exist (basis failing the DB word rule → 400, no output raised, row unlinked)", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const res = await inject(env.app, dlg, "POST", url(`legal_mapping:${mappingId}`), concur(PUNCT_BASIS));
    expect(res.statusCode).toBe(400);
    expect(body(res).error).toBe("AI_SIGNOFF_BASIS_INVALID");
    expect(await gateRows(query, `legal_mapping:${mappingId}`)).toEqual({ outputs: [], signoffs: [], uses: [] });
    expect((await row("legal_mapping", "mapping_id", mappingId)).ai_output_id).toBeNull();
  });

  it.skipIf(!DB_READY)("a subject table without a registry handler → 500 INTERNAL_ERROR, nothing written", async () => {
    const ref = `report_instance:${randomUUID()}`;
    const res = await inject(env.app, dlg, "POST", url(ref), concur());
    expect(res.statusCode, res.body).toBe(500);
    expect(body(res).error).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(body(res))).not.toMatch(/registry|report_instance/);
    expect(await gateRows(query, ref)).toEqual({ outputs: [], signoffs: [], uses: [] });
  });

  it.skipIf(!DB_READY)("a subject outside the caller's jurisdiction is invisible on this generic route (404, SR-NODE-DESC)", async () => {
    const mappingId = await newMapping(await newAlert(env.unit.unitId));
    const other = await delegationToken(env.pair, { aud: "dopams", username: officer.username, postings: [posting(OTHER_DISTRICT, 4)] });
    const res = await inject(env.app, other, "POST", url(`legal_mapping:${mappingId}`), concur());
    expect(res.statusCode, res.body).toBe(404);
    expect((await gateRows(query, `legal_mapping:${mappingId}`)).signoffs).toEqual([]);
  });
});
