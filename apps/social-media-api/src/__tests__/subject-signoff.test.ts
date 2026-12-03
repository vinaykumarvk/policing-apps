// TS-FR012-INT-04 (Social Media; API-SIGN-006): sign an unlinked legacy row by subjectRef — lazy raise + link + sign +
// legacy state commit together; a table without a registry handler → 500 INTERNAL_ERROR with nothing written (TC-024).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";
import { GOOD_BASIS, GUNTUR_DIST, body, delegationToken, gateRows, inject, newAlert, newCase, posting, row, smEnv, unlinkedAutoMapping, type SmEnv } from "./helpers/sm-signoff";

let env: SmEnv;
let dlg: string;

beforeAll(async () => {
  env = await smEnv();
  dlg = await delegationToken(env.pair, { aud: "social-media", username: env.signer.username, postings: [posting(GUNTUR_DIST, 4)] });
});

afterAll(async () => {
  await env?.app.close();
  vi.unstubAllEnvs();
});

const url = (subjectRef: string) => `/api/v1/ai-outputs/subjects/${encodeURIComponent(subjectRef)}/signoff`;

describe("POST /api/v1/ai-outputs/subjects/{subjectRef}/signoff", () => {
  it.skipIf(!DB_READY)("unlinked AI legal_mapping row → raise + link + sign + legacy state in one transaction", async () => {
    const id = await unlinkedAutoMapping(await newAlert());
    const res = await inject(env.app, dlg, "POST", url(`legal_mapping:${id}`), { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    const b = body(res);
    const lm = await row("legal_mapping", "mapping_id", id);
    expect(lm).toMatchObject({ confirmed: true, reviewer_status: "APPROVED", ai_output_id: b.outputId });
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.outputs).toEqual([expect.objectContaining({ output_id: b.outputId, status: "SIGNED_CONCUR", requested_by: "system:social-media:legacy-backfill" })]);
    expect(g.signoffs).toHaveLength(1);
    expect(g.uses).toHaveLength(1);
  });

  it.skipIf(!DB_READY)("unlinked SM classification_result → REVIEWED with its own RISK_FLAG output", async () => {
    const alertId = await newAlert();
    const c = await query(
      `INSERT INTO classification_result (entity_type, entity_id, category, risk_score, classified_by, classified_by_llm, review_status)
       VALUES ('sm_alert', $1, 'NARCOTICS', 80, 'SYSTEM', TRUE, 'NEEDS_REVIEW') RETURNING classification_id`,
      [alertId],
    );
    const id = c.rows[0].classification_id;
    const res = await inject(env.app, dlg, "POST", url(`classification_result:${id}`), { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    expect(await row("classification_result", "classification_id", id)).toMatchObject({ review_status: "REVIEWED", ai_output_id: body(res).outputId });
  });

  it.skipIf(!DB_READY)("table without a registry handler → 500 INTERNAL_ERROR before any insert (no ai_output, no ai_signoff)", async () => {
    const caseId = await newCase();
    const res = await inject(env.app, dlg, "POST", url(`case_record:${caseId}`), { decision: "CONCUR", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(500);
    expect(body(res).error).toBe("INTERNAL_ERROR");
    const g = await gateRows(query, `case_record:${caseId}`);
    expect(g.outputs).toHaveLength(0);
    expect(g.signoffs).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("REJECT keeps the link; output REJECTED; legacy reject state", async () => {
    const id = await unlinkedAutoMapping(await newAlert());
    const res = await inject(env.app, dlg, "POST", url(`legal_mapping:${id}`), { decision: "REJECT", basis: GOOD_BASIS });
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res).outputStatus).toBe("REJECTED");
    expect(await row("legal_mapping", "mapping_id", id)).toMatchObject({ reviewer_status: "REJECTED", confirmed: false, ai_output_id: body(res).outputId });
  });
});
