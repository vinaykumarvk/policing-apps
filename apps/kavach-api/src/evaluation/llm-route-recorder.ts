// LLM-route recorder (LLD FR-013 §5.5, §7.1; AC-004-4, AC-005-4; THR-MODEL-LLM-ROUTES; amendment A-4: T-ER-01 actor
// "kavach-api accuracy suite"). The FR-004 / FR-005 accuracy suites (scripts/eval.ts --record) store their measured
// ratio as an evaluation_run of the route's model_version (model_type LLM_ROUTE, version = prompt version) through the
// same kavach.complete_evaluation_run as the Python harness, in ONE transaction. The expected transitions are computed
// in code (D-3 rules) and must equal the function's; a mismatch rolls everything back.
import type { Pool, PoolClient } from "pg";
import { BASELINE_NAME, familyOf, metricPassed, thresholdFor, type ThresholdsFile } from "./families";
import { expectedTransitions, latestSet } from "./evaluation-service";
import type { UatReport } from "./report-render";

export type LlmRouteModel = "NL_TO_SQL" | "HYBRID_ROUTER";
export type LlmRouteMetric = "EXECUTION_ACCURACY" | "MIXED_BOTH_CITED";

export interface RecordInput {
  modelName: LlmRouteModel;
  /** model_version.version (the route's prompt version) */
  promptVersion: string;
  metric: LlmRouteMetric;
  /** ratio 0..1 */
  value: number;
  failureModes: string[];
  method: string;
  /** "ci" or the operator / user id */
  triggeredBy: string;
}
export interface RecordResult { evalRunId: string; passed: boolean; transitions: string[]; statusBefore: string; statusAfter: string }

const METRIC_OF: Record<LlmRouteModel, LlmRouteMetric> = { NL_TO_SQL: "EXECUTION_ACCURACY", HYBRID_ROUTER: "MIXED_BOTH_CITED" };
const round5 = (v: number) => Math.round(v * 1e5) / 1e5;

export async function recordLlmRouteRun(pool: Pool, input: RecordInput, opts: { thresholds?: ThresholdsFile; now?: () => Date } = {}): Promise<RecordResult> {
  if (METRIC_OF[input.modelName] !== input.metric) throw new Error(`${input.modelName} is recorded with ${METRIC_OF[input.modelName]}, not ${input.metric}`);
  if (!(Number.isFinite(input.value) && input.value >= 0 && input.value <= 1)) throw new Error("value must be a ratio 0..1");
  if (!input.promptVersion) throw new Error("promptVersion is required");
  const family = familyOf(input.modelName) as string;
  const threshold = thresholdFor(input.modelName, input.metric, opts.thresholds);
  const now = opts.now ?? (() => new Date());

  // 1. the version exists (CANDIDATE on first sight)
  await pool.query(
    `INSERT INTO kavach.model_version (model_name, version, model_type, params) VALUES ($1, $2, 'LLM_ROUTE', '{}'::jsonb)
     ON CONFLICT (model_name, version) DO NOTHING`,
    [input.modelName, input.promptVersion],
  );
  const mv = (
    await pool.query(
      `SELECT model_version_id::text AS id, model_type, training_data_sha256, params FROM kavach.model_version WHERE model_name = $1 AND version = $2`,
      [input.modelName, input.promptVersion],
    )
  ).rows[0];
  if (mv.model_type !== "LLM_ROUTE") throw new Error(`${input.modelName}/${input.promptVersion} is not an LLM_ROUTE version`);
  // 2. the latest set of the family
  const set = await latestSet(pool, family);
  if (!set) throw new Error(`evaluation set missing: no ${family} set registered`); // LLD §5.5 step 2 (EVAL_SET_MISSING)
  const setRow = (await pool.query(`SELECT name, version, sha256, provenance, generator_run_id::text AS g, split_rule FROM kavach.evaluation_set WHERE eval_set_id = $1`, [set.eval_set_id])).rows[0];
  // 3. baseline = latest COMPLETED run of another version of the route ('ALL' row of this metric)
  const base = (
    await pool.query(
      `SELECT m.value, mv.version FROM kavach.evaluation_run r
         JOIN kavach.model_version mv ON mv.model_version_id = r.model_version_id
         JOIN kavach.evaluation_metric m ON m.eval_run_id = r.eval_run_id AND m.metric = $2 AND m.series_key = 'ALL'
        WHERE mv.model_name = $1 AND mv.version <> $3 AND r.status = 'COMPLETED'
        ORDER BY r.finished_at DESC NULLS LAST, r.started_at DESC LIMIT 1`,
      [input.modelName, input.metric, input.promptVersion],
    )
  ).rows[0];
  const baselineValue = base ? Number(base.value) : null;
  const value = round5(input.value);
  const passed = metricPassed(input.metric, value, threshold);
  if (passed === null) throw new Error(`thresholds.json: ${input.modelName}.${input.metric} has no threshold`);

  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN");
    let evalRunId: string;
    let startedAt: string;
    try {
      const ins = await client.query(
        `INSERT INTO kavach.evaluation_run (model_version_id, eval_set_id, dataset_provenance, status, triggered_by)
         VALUES ($1, $2, $3, 'RUNNING', $4) RETURNING eval_run_id::text AS id, started_at`,
        [mv.id, set.eval_set_id, setRow.provenance, input.triggeredBy],
      );
      evalRunId = ins.rows[0].id;
      startedAt = new Date(ins.rows[0].started_at).toISOString();
    } catch (e) {
      if ((e as { code?: string; constraint?: string }).code === "23505") throw new Error("EVALUATION_RUN_IN_PROGRESS");
      throw e;
    }
    await client.query(
      `INSERT INTO kavach.evaluation_metric (eval_run_id, metric, series_key, value, baseline_value, threshold) VALUES ($1, $2, 'ALL', $3, $4, $5)`,
      [evalRunId, input.metric, value, baselineValue, threshold],
    );
    const status = (await client.query(`SELECT status FROM kavach.model_version WHERE model_version_id = $1 FOR UPDATE`, [mv.id])).rows[0].status as string;
    const others = (
      await client.query(
        `SELECT bool_or(status = 'APPROVED' AND model_version_id <> $2) AS approved, bool_or(status = 'RETIRED') AS retired
           FROM kavach.model_version WHERE model_name = $1`,
        [input.modelName, mv.id],
      )
    ).rows[0];
    const expected = expectedTransitions(status, passed, Boolean(others.approved), Boolean(others.retired));
    const failureModes = [
      ...input.failureModes,
      "Metrics are measured on synthetic data with planted patterns; real-data performance is unknown",
      ...(baselineValue === null ? ["no previous prompt version: baseline not available (THR-MODEL-LLM-ROUTES, LLD FR-013 A-4)"] : []),
    ];
    const report: UatReport = {
      reportVersion: 1,
      label: "synthetic",
      title: `UAT report — ${input.modelName} ${input.promptVersion}`,
      run: { evalRunId, status: "COMPLETED", passed, triggeredBy: input.triggeredBy, startedAt, finishedAt: now().toISOString() },
      model: { modelVersionId: mv.id, modelName: input.modelName, version: input.promptVersion, modelType: "LLM_ROUTE", trainingDataSha256: mv.training_data_sha256 ?? null, params: mv.params ?? {} },
      method: `${input.method} ${setRow.split_rule}`.trim(),
      datasetProvenance: {
        provenance: setRow.provenance,
        evalSet: { name: setRow.name, version: setRow.version, sha256: setRow.sha256, generatorRunId: setRow.g ?? null },
        generator: null,
        statement: "All data is synthetic, generated by apps/cctns-simulator; no department data was used (BR-G1).",
      },
      metrics: [{
        metric: input.metric, seriesKey: "ALL", value, baselineValue,
        baselineName: baselineValue === null ? "no previous prompt version" : `${BASELINE_NAME[family]} (${base.version})`,
        threshold, passed, label: "synthetic",
      }],
      fairness: [],
      verdict: {
        passed, modelStatusBefore: status, modelStatusAfter: expected.after, transitions: expected.transitions,
        shortfall: passed ? [] : [{ metric: input.metric, seriesKey: "ALL", value, threshold }],
      },
      failureModes,
      generatedAt: now().toISOString(),
    };
    const fn = (
      await client.query(
        `SELECT status_before, status_after, transitions FROM kavach.complete_evaluation_run($1, $2, $3::jsonb, $4)`,
        [evalRunId, passed, JSON.stringify(report), `/api/v1/evaluation/runs/${evalRunId}/report`],
      )
    ).rows[0];
    const got = (fn.transitions ?? []) as string[];
    if (got.join(",") !== expected.transitions.join(",") || fn.status_after !== expected.after) {
      throw new Error(`transition self-check failed: expected ${expected.transitions.join(",")} got ${got.join(",")}`);
    }
    await client.query("COMMIT");
    return { evalRunId, passed, transitions: got, statusBefore: fn.status_before, statusAfter: fn.status_after };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
