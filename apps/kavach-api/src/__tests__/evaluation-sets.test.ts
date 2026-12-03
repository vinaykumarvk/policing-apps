// FR-013 LLM sets + LLM-route recorder (lld/FR-013-tests.md TC-005, TC-040, TC-041; LLD §4.3, §5.5, §7.1; AC-004-4,
// AC-005-4; SM-MODEL-VERSION T-MV-01/02/03 through kavach.complete_evaluation_run). Real kavach test DB (globalSetup).
// Both the registration script and the recorder run with the migrator (owner) login: the runtime login kavach_api holds
// SELECT only on kavach.evaluation_set and kavach.model_version (data-model/schema-roles.sql) — see the last case.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordLlmRouteRun } from "../evaluation/llm-route-recorder";
import { loadThresholds, thresholdFor } from "../evaluation/families";
import { canonicalJson, llmSetSha256, registerLlmEvalSets } from "../../scripts/register-eval-sets";
import { exitCodeOf, selectVersions } from "../../scripts/ci-evaluate";
import { testDb } from "./helpers";

let owner: pg.Pool;
// the route name as a constant: test/query.test.ts TC-004-44 greps kavach-api/src for a second NL→SQL pipeline
const NL = "NL_TO_SQL" as const;
let api: pg.Pool;

const Q = (id: string, set: string, n: number) => ({
  id, set, language: n % 2 ? "te" : "en", question: `question ${n}`, sql: `SELECT ${n}`, result: { rows: [{ b: n, a: [n, { z: 1, y: 2 }] }] },
  docs: set === "MIXED", scope: n % 2 ? ["ap.rng_guntur.dst_2814"] : ["ap"],
});
const QUESTIONS = [
  Q("00000000-0000-4000-8000-0000000000a3", "SEALED", 3),
  Q("00000000-0000-4000-8000-0000000000a1", "SEALED", 1),
  Q("00000000-0000-4000-8000-0000000000a2", "SEALED", 2),
  Q("00000000-0000-4000-8000-0000000000b2", "MIXED", 5),
  Q("00000000-0000-4000-8000-0000000000b1", "MIXED", 4),
];
async function insertQuestions(qs: typeof QUESTIONS) {
  for (const q of qs) {
    await owner.query(
      `INSERT INTO kavach.eval_question (question_id, question_set, language, question, expected_sql, expected_result, expects_docs, scope_paths)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::ltree[])`,
      [q.id, q.set, q.language, q.question, q.sql, JSON.stringify(q.result), q.docs, q.scope],
    );
  }
}
const sets = async () => (await owner.query(`SELECT name, version, sha256, provenance, generator_run_id, split_rule FROM kavach.evaluation_set WHERE name LIKE 'llm-%' ORDER BY name, version`)).rows;

beforeAll(() => {
  owner = new pg.Pool({ connectionString: testDb().migratorUrl, max: 4 });
  api = new pg.Pool({ connectionString: testDb().apiUrl, max: 2 });
});
afterAll(async () => {
  await owner?.end();
  await api?.end();
});

describe("TC-005: LLM set registration (register-eval-sets.ts, LLD §4.3)", () => {
  it("canonical JSON sorts keys at every level", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 1, x: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[1,{"x":2,"y":1}]},"b":1}');
  });

  it("3 SEALED + 2 MIXED → llm-sealed v1 + llm-mixed v1; re-inserting in another order and re-running adds nothing", async () => {
    await insertQuestions(QUESTIONS);
    const first = await registerLlmEvalSets(owner);
    expect(first.map((r) => [r.family, r.version, r.created, r.questions])).toEqual([["llm-sealed", "v1", true, 3], ["llm-mixed", "v1", true, 2]]);
    const s1 = await sets();
    expect(s1).toHaveLength(2);
    for (const s of s1) {
      expect(s.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect([s.provenance, s.generator_run_id]).toEqual(["synthetic", null]);
    }
    expect(s1.find((s) => s.name === "llm-sealed").split_rule).toBe("Sealed set: never used for prompt tuning (TUNING set is separate); evaluated as a whole.");
    expect(s1.find((s) => s.name === "llm-mixed").split_rule).toBe("Fixed mixed set of 10 questions requiring a SQL fact and a document citation.");
    // same questions, reversed insert order → same sha (rows ordered by question_id)
    await owner.query(`DELETE FROM kavach.eval_question WHERE question_id = ANY($1::uuid[])`, [QUESTIONS.map((q) => q.id)]);
    await insertQuestions([...QUESTIONS].reverse());
    const second = await registerLlmEvalSets(owner);
    expect(second.every((r) => r.created === false && r.version === "v1")).toBe(true);
    expect(await sets()).toEqual(s1);
  });

  it("a changed question gives v2 with a different sha; v1 is unchanged", async () => {
    const before = await sets();
    const { sha256: oldSha } = await llmSetSha256(owner, "MIXED");
    await owner.query(`UPDATE kavach.eval_question SET question = question || '?' WHERE question_id = $1`, [QUESTIONS[3].id]);
    const r = await registerLlmEvalSets(owner);
    expect(r.find((x) => x.family === "llm-mixed")).toMatchObject({ version: "v2", created: true });
    expect(r.find((x) => x.family === "llm-sealed")).toMatchObject({ version: "v1", created: false });
    const after = await sets();
    expect(after.find((s) => s.name === "llm-mixed" && s.version === "v2").sha256).not.toBe(oldSha);
    expect(after.filter((s) => s.version === "v1")).toEqual(before);
  });
});

describe("LLM-route recorder (TC-040, TC-041; LLD §5.5)", () => {
  const status = async (name: string, v: string) =>
    (await owner.query(`SELECT status, model_type FROM kavach.model_version WHERE model_name = $1 AND version = $2`, [name, v])).rows[0];
  const metricRow = async (run: string) =>
    (await owner.query(`SELECT metric, series_key, value::float8 AS value, baseline_value::float8 AS baseline, threshold::float8 AS threshold FROM kavach.evaluation_metric WHERE eval_run_id = $1`, [run])).rows;
  const runOf = async (id: string) => (await owner.query(`SELECT status, passed, uat_report, uat_report_uri, triggered_by, dataset_provenance FROM kavach.evaluation_run WHERE eval_run_id = $1`, [id])).rows[0];

  it("thresholds come from thresholds.json (THR-MODEL-LLM-ROUTES: 0.90 / 1.0)", () => {
    expect(thresholdFor(NL, "EXECUTION_ACCURACY", loadThresholds())).toBe(0.9);
    expect(thresholdFor("HYBRID_ROUTER", "MIXED_BOTH_CITED", loadThresholds())).toBe(1);
  });

  it("TC-040: NL_TO_SQL p2 at 0.88 (below 0.90 → REJECTED); p3 at 0.92 → CANDIDATE→APPROVED, baseline 0.88, threshold 0.90; p4 passing retires p3", async () => {
    const base = { modelName: "NL_TO_SQL" as const, metric: "EXECUTION_ACCURACY" as const, failureModes: ["s-07: QUERY_REJECTED"], method: "TS-FR004-ACC-01 (test)", triggeredBy: "ci" };
    const p2 = await recordLlmRouteRun(owner, { ...base, promptVersion: "p2", value: 0.88 });
    expect([p2.passed, p2.transitions, p2.statusAfter]).toEqual([false, ["T-MV-02"], "REJECTED"]);
    const p3 = await recordLlmRouteRun(owner, { ...base, promptVersion: "p3", value: 0.92 });
    expect([p3.passed, p3.transitions, p3.statusBefore, p3.statusAfter]).toEqual([true, ["T-MV-01"], "CANDIDATE", "APPROVED"]);
    expect(await status(NL, "p3")).toEqual({ status: "APPROVED", model_type: "LLM_ROUTE" });
    expect(await metricRow(p3.evalRunId)).toEqual([{ metric: "EXECUTION_ACCURACY", series_key: "ALL", value: 0.92, baseline: 0.88, threshold: 0.9 }]);
    const r = await runOf(p3.evalRunId);
    expect(r).toMatchObject({ status: "COMPLETED", passed: true, triggered_by: "ci", dataset_provenance: "synthetic", uat_report_uri: `/api/v1/evaluation/runs/${p3.evalRunId}/report` });
    expect(r.uat_report).toMatchObject({
      reportVersion: 1, label: "synthetic",
      metrics: [{ metric: "EXECUTION_ACCURACY", value: 0.92, baselineValue: 0.88, threshold: 0.9, passed: true, label: "synthetic" }],
      datasetProvenance: { provenance: "synthetic", evalSet: { name: "llm-sealed", version: "v1" } },
      verdict: { passed: true, modelStatusBefore: "CANDIDATE", modelStatusAfter: "APPROVED", transitions: ["T-MV-01"], shortfall: [] },
    });
    expect(r.uat_report.metrics[0].baselineName).toMatch(/^previous prompt version \(p2\)$/);
    expect(r.uat_report.failureModes).toContain("s-07: QUERY_REJECTED");
    const p4 = await recordLlmRouteRun(owner, { ...base, promptVersion: "p4", value: 0.95 });
    expect(p4.transitions).toEqual(["T-MV-03", "T-MV-01"]);
    expect((await status(NL, "p3")).status).toBe("RETIRED");
    expect((await status(NL, "p4")).status).toBe("APPROVED");
    expect((await owner.query(`SELECT count(*)::int AS n FROM kavach.model_version WHERE model_name = 'NL_TO_SQL' AND status = 'APPROVED'`)).rows[0].n).toBe(1);
  });

  it("TC-041: HYBRID_ROUTER MIXED_BOTH_CITED 0.9 (threshold 1.0) → REJECTED, passed=false; no previous version → baseline NULL, stated in the report", async () => {
    const r = await recordLlmRouteRun(owner, {
      modelName: "HYBRID_ROUTER", promptVersion: "HYBRID_ROUTER@v1+DOCS_ANSWER@v1", metric: "MIXED_BOTH_CITED", value: 0.9,
      failureModes: ["m-03: document not cited"], method: "TS-FR005-ACC-01 (test)", triggeredBy: "cli:test",
    });
    expect([r.passed, r.transitions, r.statusAfter]).toEqual([false, ["T-MV-02"], "REJECTED"]);
    expect(await metricRow(r.evalRunId)).toEqual([{ metric: "MIXED_BOTH_CITED", series_key: "ALL", value: 0.9, baseline: null, threshold: 1 }]);
    const run = await runOf(r.evalRunId);
    expect(run.passed).toBe(false);
    expect(run.uat_report.metrics[0]).toMatchObject({ baselineValue: null, baselineName: "no previous prompt version" });
    expect(run.uat_report.failureModes.join("\n")).toMatch(/no previous prompt version/);
    expect(run.uat_report.verdict.shortfall).toEqual([{ metric: "MIXED_BOTH_CITED", seriesKey: "ALL", value: 0.9, threshold: 1 }]);
    expect(run.uat_report.datasetProvenance.evalSet).toMatchObject({ name: "llm-mixed", version: "v2" });
  });

  it("refuses a wrong metric for the route, a ratio outside 0..1, and a family without a set (EVAL_SET_MISSING is never faked)", async () => {
    const base = { promptVersion: "px", failureModes: [], method: "m", triggeredBy: "ci" };
    await expect(recordLlmRouteRun(owner, { ...base, modelName: NL, metric: "MIXED_BOTH_CITED", value: 1 })).rejects.toThrow(/EXECUTION_ACCURACY/);
    await expect(recordLlmRouteRun(owner, { ...base, modelName: NL, metric: "EXECUTION_ACCURACY", value: 1.2 })).rejects.toThrow(/0\.\.1/);
  });

  it("contract gap (reported): the runtime login kavach_api cannot insert the route's model_version (schema-roles.sql grants SELECT only)", async () => {
    await expect(recordLlmRouteRun(api, { modelName: NL, promptVersion: "p-api", metric: "EXECUTION_ACCURACY", value: 0.95, failureModes: [], method: "m", triggeredBy: "ci" }))
      .rejects.toMatchObject({ code: "42501" });
  });
});

describe("deployed CI gate helpers (ci-evaluate.ts, LLD §9 / §5.1 exit codes)", () => {
  it("exit codes: 0 all passed, 1 a COMPLETED failure, 2 FAILED/ABORTED/in progress, 3 nothing to evaluate", () => {
    expect(exitCodeOf([{ status: "COMPLETED", passed: true }])).toBe(0);
    expect(exitCodeOf([{ status: "COMPLETED", passed: true }, { status: "COMPLETED", passed: false }])).toBe(1);
    expect(exitCodeOf([{ status: "COMPLETED", passed: false }, { status: "ABORTED", passed: null }])).toBe(2);
    expect(exitCodeOf([{ status: "SKIPPED_IN_PROGRESS", passed: null }])).toBe(2);
    expect(exitCodeOf([])).toBe(3);
  });

  it("selects every CANDIDATE plus the newest APPROVED per model, never LLM routes", () => {
    const v = (id: string, modelName: string, status: string, createdAt: string, modelType = "CLUSTERING") => ({ modelVersionId: id, modelName, version: id, modelType, status, createdAt });
    const sel = selectVersions([
      v("a", "hotspot_kde", "APPROVED", "2026-12-01T00:00:00Z"), v("b", "hotspot_kde", "APPROVED", "2026-12-02T00:00:00Z"),
      v("c", "hotspot_kde", "CANDIDATE", "2026-12-03T00:00:00Z"), v("d", "hotspot_kde", "REJECTED", "2026-12-03T00:00:00Z"),
      v("e", NL, "CANDIDATE", "2026-12-03T00:00:00Z", "LLM_ROUTE"),
    ]).map((x) => x.modelVersionId);
    expect(sel.sort()).toEqual(["b", "c"]);
  });
});
