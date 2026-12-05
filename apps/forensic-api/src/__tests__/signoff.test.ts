/**
 * TS-FR012-INT-01 (forensic part, `npm run test:forensic -- signoff`): the legacy approve path records through the gate;
 * approving without a signed output → AI_GATE_SIGNOFF_REQUIRED; the generic (outputId) route — the path the KAVACH queue
 * forwards to with a delegation token — and the legacy wrapper apply the SAME legacy state through one code path;
 * an injected legacy write failure leaves the output PENDING_REVIEW (TC-028); registry completeness at startup
 * (TC-024 / TC-055: process exits 1) and an unregistered subject table → INTERNAL_ERROR before any insert.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { signOffAndApply, type LegacyStateRegistry, type VerifiedPrincipal } from "@puda/ai-signoff";
import { GOOD_BASIS, delegationToken, gateRows, inject, posting } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { getClient, pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { FORENSIC_LEGACY_REGISTRY, raiseLegalMappingOutput } from "../ai-signoff-registry";
import { startupRegistryCheck } from "../ai-signoff-audit";
import { GNT_DISTRICT, json, newCase, newMapping, setupFr012, sqlError, type Fr012Ctx } from "./fr012-helpers";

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

async function raised(mappingId: string): Promise<string> {
  const c = await getClient();
  try {
    await c.query("BEGIN");
    const id = await raiseLegalMappingOutput(c, mappingId, "system:forensic:legal-mapper");
    await c.query("COMMIT");
    return id;
  } finally {
    c.release();
  }
}

const principalOf = (username: string): VerifiedPrincipal => ({
  username,
  source: "session",
  scopePaths: [GNT_DISTRICT],
  postings: [posting(GNT_DISTRICT)],
  roles: ["SUPERVISOR"],
});

describe("TS-FR012-INT-01 forensic: legacy approve records through the gate", () => {
  it.skipIf(!DB_READY)("approving an AI mapping without a signed output is refused by the DB (AI_GATE_SIGNOFF_REQUIRED)", async () => {
    const id = await newMapping(caseId);
    await raised(id); // linked but still PENDING_REVIEW
    expect(await sqlError(`UPDATE legal_mapping SET confirmed = true, confirmed_by = $2, confirmed_at = now() WHERE mapping_id = $1`, [id, ctx.supA.userId])).toBe(
      "AI_GATE_SIGNOFF_REQUIRED",
    );
  });

  it.skipIf(!DB_READY)("the same sign-off via the generic route (delegation, as forwarded by the KAVACH queue) and via the legacy wrapper yields identical ai_signoff + legacy state", async () => {
    const viaLegacy = await newMapping(caseId);
    const viaGeneric = await newMapping(caseId);
    const genericOutput = await raised(viaGeneric);

    const legacyRes = await inject(ctx.app, ctx.supA.token, "POST", `/api/v1/legal/mappings/${viaLegacy}/approve`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(legacyRes.statusCode, legacyRes.body).toBe(200);

    const dlg = await delegationToken(ctx.pair, { aud: "forensic", username: ctx.supA.username, postings: [posting(GNT_DISTRICT)] });
    const genericRes = await inject(ctx.app, dlg, "POST", `/api/v1/ai-outputs/${genericOutput}/signoff`, { decision: "CONCUR", basis: GOOD_BASIS });
    expect(genericRes.statusCode, genericRes.body).toBe(201);
    expect(json(genericRes).outputStatus).toBe("SIGNED_CONCUR");

    const legacyState = async (id: string) =>
      (await query(`SELECT state_id, confirmed, confirmed_by, approved_by, rationale, (ai_output_id IS NOT NULL) AS linked FROM legal_mapping WHERE mapping_id = $1`, [id])).rows[0];
    expect(await legacyState(viaGeneric)).toEqual(await legacyState(viaLegacy));
    const strip = (s: Record<string, unknown>) => ({ decision: s.decision, signer: s.signer_user_id, rank: s.signer_rank_level, node: s.signer_node_path, basis: s.basis });
    const a = await gateRows(query, `legal_mapping:${viaLegacy}`);
    const b = await gateRows(query, `legal_mapping:${viaGeneric}`);
    expect(b.signoffs.map(strip)).toEqual(a.signoffs.map(strip));
    expect(a.uses).toHaveLength(1);
    expect(b.uses).toHaveLength(1);
  });
});

describe("single transaction and registry", () => {
  it.skipIf(!DB_READY)("TC-028 rollback on legacy apply failure: no ai_signoff, no ai_output_use, output stays PENDING_REVIEW", async () => {
    const id = await newMapping(caseId);
    const outputId = await raised(id);
    const failing: LegacyStateRegistry = {
      ...FORENSIC_LEGACY_REGISTRY,
      legal_mapping: {
        ...(FORENSIC_LEGACY_REGISTRY.legal_mapping as object),
        table: "legal_mapping",
        modifyAllowed: true,
        apply: async () => {
          throw new Error("injected legacy UPDATE failure");
        },
      } as LegacyStateRegistry[string],
    };
    const c = await pool.connect();
    try {
      await expect(
        signOffAndApply(c, failing, { outputId, principal: principalOf(ctx.supA.username), decision: "CONCUR", basis: GOOD_BASIS, requestId: "tc-028" }),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    } finally {
      c.release();
    }
    const g = await gateRows(query, `legal_mapping:${id}`);
    expect(g.outputs).toEqual([expect.objectContaining({ output_id: outputId, status: "PENDING_REVIEW" })]);
    expect(g.signoffs).toHaveLength(0);
    expect(g.uses).toHaveLength(0);
    expect((await query(`SELECT state_id FROM legal_mapping WHERE mapping_id = $1`, [id])).rows[0].state_id).toBe("SUGGESTED");
  });

  it.skipIf(!DB_READY)("subject_ref table missing from the registry → INTERNAL_ERROR before any insert (no ai_output, no ai_signoff)", async () => {
    const id = await newMapping(caseId);
    const { legal_mapping: _omit, ...partial } = FORENSIC_LEGACY_REGISTRY;
    // scoped to this subject: a global count races with other test files inserting ai_output rows in parallel (AM-FLAKY-COUNTS)
    const subjectCount = async () => (await query(`SELECT count(*)::int AS n FROM ai_output WHERE subject_ref = $1`, [`legal_mapping:${id}`])).rows[0].n;
    const before = await subjectCount();
    const c = await pool.connect();
    try {
      await expect(
        signOffAndApply(c, partial, { subjectRef: `legal_mapping:${id}`, principal: principalOf(ctx.supA.username), decision: "CONCUR", basis: GOOD_BASIS, requestId: "tc-024" }),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    } finally {
      c.release();
    }
    expect(await subjectCount()).toBe(before);
    expect((await gateRows(query, `legal_mapping:${id}`)).signoffs).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("TC-024 / TC-055 startup check: a trg_gate table without a handler (or mapped to NO_LEGACY_STATE) → exit 1; the full registry passes", async () => {
    const exits: number[] = [];
    const exit = (code: number) => void exits.push(code);
    const quiet = { error: () => undefined };
    expect(await startupRegistryCheck(FORENSIC_LEGACY_REGISTRY, pool, exit, quiet)).toBe(true);
    const { report: _r, ...noReport } = FORENSIC_LEGACY_REGISTRY;
    expect(await startupRegistryCheck(noReport, pool, exit, quiet)).toBe(false);
    expect(await startupRegistryCheck({ ...FORENSIC_LEGACY_REGISTRY, ai_finding: "NO_LEGACY_STATE" }, pool, exit, quiet)).toBe(false);
    expect(exits).toEqual([1, 1]);
    // the forensic DB carries exactly the three gated tables of LLD §4.3
    const gated = (await query(`SELECT DISTINCT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname = 'trg_gate' AND NOT t.tgisinternal ORDER BY 1`)).rows.map(
      (r: { relname: string }) => r.relname,
    );
    expect(gated).toEqual(["ai_finding", "legal_mapping", "report"]);
    expect(Object.keys(FORENSIC_LEGACY_REGISTRY).sort()).toEqual(gated);
  });
});
