// FR-013 evaluation service (LLD FR-013 §6.2 handler SQL, §6.1 behaviour, D-1, D-2, D-8, D-9). Read side for
// kavachListModelVersions / kavachListEvaluationRuns / kavachGetEvaluationRun, the start flow (analytics AN-006 creates
// the RUNNING row, D-1) and the cancel transition T-ER-03. Every metric is labelled "synthetic" (BR-G1).
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { AnalyticsError, type AnalyticsClient } from "../analytics/client";
import { familyOf, metricPassed } from "./families";

export const MODEL_STATUSES = ["CANDIDATE", "APPROVED", "REJECTED", "RETIRED"] as const;
export const MODEL_TYPES = ["CLASSIFIER", "CLUSTERING", "FORECAST", "ANOMALY", "LLM_ROUTE"] as const;
export const RUN_STATUSES = ["RUNNING", "COMPLETED", "FAILED", "ABORTED"] as const;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Contract error (error-taxonomy codes only); mapped to the ENV-API-CORE envelope by the routes. */
export class EvaluationError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly extra: { details?: Record<string, unknown>; retryAfterS?: number; reason?: string } = {},
  ) {
    super(message);
    this.name = "EvaluationError";
  }
}

export interface MetricDto {
  metric: string;
  seriesKey: string;
  value: number;
  baselineValue: number | null;
  threshold: number | null;
  passed: boolean | null;
  label: "synthetic";
}
export interface FairnessDto { groupDimension: string; groupValue: string; metric: string; value: number; support: number; label: "synthetic" }
export interface RunDto {
  evalRunId: string;
  modelVersionId: string;
  evalSetId: string;
  evalSetVersion?: string;
  evalSetSha256?: string;
  /** additive: the set's time-ordered split rule (AC-013-4), shown under the metrics (SCR-012) */
  evalSetSplitRule?: string;
  datasetProvenance: string;
  status: string;
  passed: boolean | null;
  metrics: MetricDto[];
  fairness?: FairnessDto[];
  uatReportUri: string | null;
  triggeredBy: string;
  startedAt: string;
  finishedAt: string | null;
}
export interface ModelVersionDto {
  modelVersionId: string;
  modelName: string;
  version: string;
  modelType: string;
  status: string;
  trainingDataSha256: string | null;
  latestRun: RunDto | null;
  createdAt: string;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());

type Q = Pick<Pool, "query"> | PoolClient;

export function metricDto(r: { metric: string; series_key: string; value: unknown; baseline_value: unknown; threshold: unknown }): MetricDto {
  const value = Number(r.value);
  const threshold = num(r.threshold);
  return {
    metric: r.metric,
    seriesKey: r.series_key,
    value,
    baselineValue: num(r.baseline_value),
    threshold,
    passed: metricPassed(r.metric, value, threshold),
    label: "synthetic",
  };
}

function runDto(r: Record<string, unknown>, metrics: MetricDto[], fairness?: FairnessDto[]): RunDto {
  return {
    evalRunId: String(r.eval_run_id),
    modelVersionId: String(r.model_version_id),
    evalSetId: String(r.eval_set_id),
    ...(r.eval_set_version != null ? { evalSetVersion: String(r.eval_set_version) } : {}),
    ...(r.eval_set_sha256 != null ? { evalSetSha256: String(r.eval_set_sha256) } : {}),
    ...(r.eval_set_split_rule != null ? { evalSetSplitRule: String(r.eval_set_split_rule) } : {}),
    datasetProvenance: String(r.dataset_provenance),
    status: String(r.run_status ?? r.status),
    passed: r.passed === null || r.passed === undefined ? null : Boolean(r.passed),
    metrics,
    ...(fairness ? { fairness } : {}),
    uatReportUri: (r.uat_report_uri as string | null) ?? null,
    triggeredBy: String(r.triggered_by),
    startedAt: iso(r.started_at) as string,
    finishedAt: iso(r.finished_at),
  };
}

async function metricsOf(q: Q, runIds: string[], allSeries: boolean): Promise<Map<string, MetricDto[]>> {
  const out = new Map<string, MetricDto[]>();
  if (runIds.length === 0) return out;
  const rows = (
    await q.query(
      `SELECT eval_run_id::text AS eval_run_id, metric, series_key, value, baseline_value, threshold FROM kavach.evaluation_metric
        WHERE eval_run_id = ANY($1::uuid[]) ${allSeries ? "" : "AND series_key = 'ALL'"}
        ORDER BY eval_run_id, metric, CASE WHEN series_key = 'ALL' THEN 0 ELSE 1 END, value DESC, series_key`,
      [runIds],
    )
  ).rows;
  for (const r of rows) {
    const list = out.get(r.eval_run_id) ?? [];
    list.push(metricDto(r));
    out.set(r.eval_run_id, list);
  }
  return out;
}

/** §6.2-a */
export async function listModelVersions(q: Q, f: { modelType?: string; status?: string }): Promise<ModelVersionDto[]> {
  const rows = (
    await q.query(
      `SELECT mv.model_version_id::text AS model_version_id, mv.model_name, mv.version, mv.model_type, mv.status AS mv_status,
              mv.training_data_sha256, mv.created_at,
              lr.eval_run_id::text AS eval_run_id, lr.eval_set_id::text AS eval_set_id, lr.dataset_provenance, lr.status AS run_status,
              lr.passed, lr.uat_report_uri, lr.triggered_by, lr.started_at, lr.finished_at,
              es.version AS eval_set_version, es.sha256 AS eval_set_sha256, es.split_rule AS eval_set_split_rule
         FROM kavach.model_version mv
         LEFT JOIN LATERAL (SELECT * FROM kavach.evaluation_run r WHERE r.model_version_id = mv.model_version_id
                             ORDER BY r.started_at DESC, r.eval_run_id DESC LIMIT 1) lr ON true
         LEFT JOIN kavach.evaluation_set es ON es.eval_set_id = lr.eval_set_id
        WHERE ($1::text IS NULL OR mv.model_type = $1) AND ($2::text IS NULL OR mv.status = $2)
        ORDER BY CASE mv.status WHEN 'APPROVED' THEN 0 WHEN 'CANDIDATE' THEN 1 WHEN 'REJECTED' THEN 2 ELSE 3 END,
                 mv.model_name, mv.created_at DESC`,
      [f.modelType ?? null, f.status ?? null],
    )
  ).rows;
  const metrics = await metricsOf(q, rows.filter((r) => r.eval_run_id).map((r) => r.eval_run_id), false);
  return rows.map((r) => ({
    modelVersionId: r.model_version_id,
    modelName: r.model_name,
    version: r.version,
    modelType: r.model_type,
    status: r.mv_status,
    trainingDataSha256: r.training_data_sha256 ?? null,
    latestRun: r.eval_run_id ? runDto({ ...r, model_version_id: r.model_version_id }, metrics.get(r.eval_run_id) ?? []) : null,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

const RUN_SELECT = `SELECT r.eval_run_id::text AS eval_run_id, r.model_version_id::text AS model_version_id, r.eval_set_id::text AS eval_set_id,
       r.dataset_provenance, r.status, r.passed, r.uat_report_uri, r.triggered_by, r.started_at, r.finished_at,
       es.version AS eval_set_version, es.sha256 AS eval_set_sha256, es.split_rule AS eval_set_split_rule
  FROM kavach.evaluation_run r JOIN kavach.evaluation_set es ON es.eval_set_id = r.eval_set_id`;

export function encodeCursor(startedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ s: startedAt, i: id }), "utf8").toString("base64url");
}
export function decodeCursor(c: string): { s: string; i: string } {
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as { s?: unknown; i?: unknown };
    if (typeof v.s !== "string" || Number.isNaN(Date.parse(v.s)) || typeof v.i !== "string" || !UUID_RE.test(v.i)) throw new Error("bad");
    return { s: v.s, i: v.i };
  } catch {
    throw new EvaluationError(400, "VALIDATION_ERROR", "invalid cursor");
  }
}

/** kavachListEvaluationRuns: keyset on (started_at, eval_run_id) desc. */
export async function listRuns(q: Q, f: { modelVersionId?: string; status?: string; limit: number; cursor?: string }) {
  const cur = f.cursor ? decodeCursor(f.cursor) : null;
  const rows = (
    await q.query(
      `${RUN_SELECT}
        WHERE ($1::uuid IS NULL OR r.model_version_id = $1) AND ($2::text IS NULL OR r.status = $2)
          AND ($3::timestamptz IS NULL OR (r.started_at, r.eval_run_id) < ($3::timestamptz, $4::uuid))
        ORDER BY r.started_at DESC, r.eval_run_id DESC LIMIT $5`,
      [f.modelVersionId ?? null, f.status ?? null, cur?.s ?? null, cur?.i ?? null, f.limit + 1],
    )
  ).rows;
  const page = rows.slice(0, f.limit);
  const metrics = await metricsOf(q, page.map((r) => r.eval_run_id), false);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => runDto(r, metrics.get(r.eval_run_id) ?? [])),
    nextCursor: rows.length > f.limit && last ? encodeCursor(new Date(last.started_at).toISOString(), last.eval_run_id) : null,
  };
}

/** kavachGetEvaluationRun: every metric row (all forecast series) + fairness rows + set version/sha256. */
export async function getRun(q: Q, evalRunId: string): Promise<RunDto | null> {
  const r = (await q.query(`${RUN_SELECT} WHERE r.eval_run_id = $1`, [evalRunId])).rows[0];
  if (!r) return null;
  const metrics = await metricsOf(q, [evalRunId], true);
  const fairness = (
    await q.query(
      `SELECT group_dimension, group_value, metric, value, support FROM kavach.fairness_metric WHERE eval_run_id = $1
        ORDER BY group_dimension, group_value, metric`,
      [evalRunId],
    )
  ).rows.map((f) => ({ groupDimension: f.group_dimension, groupValue: f.group_value, metric: f.metric, value: Number(f.value), support: Number(f.support), label: "synthetic" as const }));
  return runDto(r, metrics.get(evalRunId) ?? [], fairness);
}

export async function getRunReport(q: Q, evalRunId: string): Promise<{ status: string; report: Record<string, unknown> | null } | null> {
  const r = (await q.query(`SELECT status, uat_report FROM kavach.evaluation_run WHERE eval_run_id = $1`, [evalRunId])).rows[0];
  return r ? { status: r.status, report: r.uat_report ?? null } : null;
}

/** Latest version of a family: highest integer after the "v" (D-5). */
export async function latestSet(q: Q, family: string): Promise<{ eval_set_id: string; version: string; sha256: string } | null> {
  const r = await q.query(
    `SELECT eval_set_id::text AS eval_set_id, version, sha256 FROM kavach.evaluation_set
      WHERE name = $1 AND version ~ '^v[0-9]+$' ORDER BY substring(version from 2)::int DESC LIMIT 1`,
    [family],
  );
  return r.rows[0] ?? null;
}

export interface StartDeps {
  pool: Pool;
  analytics: () => AnalyticsClient | null;
}

/** §6.2-b (D-1: analytics creates the RUNNING row with the evalRunId generated here; nothing is written when it is down). */
export async function startRun(deps: StartDeps, body: { modelVersionId: string; evalSetId?: string }, triggeredBy: string): Promise<RunDto> {
  const mv = (await deps.pool.query(`SELECT model_name, model_type FROM kavach.model_version WHERE model_version_id = $1`, [body.modelVersionId])).rows[0];
  if (!mv) throw new EvaluationError(404, "NOT_FOUND", "model version not found");
  if (mv.model_type === "LLM_ROUTE") throw new EvaluationError(400, "VALIDATION_ERROR", "LLM routes are evaluated by the accuracy suites");
  const family = familyOf(mv.model_name);
  if (!family) throw new EvaluationError(400, "VALIDATION_ERROR", "model has no evaluation-set family");
  let evalSetId: string;
  if (body.evalSetId) {
    const s = (await deps.pool.query(`SELECT name FROM kavach.evaluation_set WHERE eval_set_id = $1`, [body.evalSetId])).rows[0];
    if (!s) throw new EvaluationError(404, "NOT_FOUND", "evaluation set not found");
    if (s.name !== family) throw new EvaluationError(400, "VALIDATION_ERROR", "evaluation set belongs to another model family");
    evalSetId = body.evalSetId;
  } else {
    const s = await latestSet(deps.pool, family);
    if (!s) throw new EvaluationError(404, "NOT_FOUND", "no evaluation set registered for this model family");
    evalSetId = s.eval_set_id;
  }
  const running = (
    await deps.pool.query(
      `SELECT eval_run_id::text AS id FROM kavach.evaluation_run WHERE model_version_id = $1 AND eval_set_id = $2 AND status = 'RUNNING'`,
      [body.modelVersionId, evalSetId],
    )
  ).rows[0];
  if (running) {
    throw new EvaluationError(409, "EVALUATION_RUN_IN_PROGRESS", "an evaluation of this version on this set is already running", {
      details: { evalRunId: running.id },
    });
  }
  const client = deps.analytics();
  if (!client) throw new EvaluationError(503, "ANALYTICS_UNAVAILABLE", "analytics service is not configured", { retryAfterS: 30, reason: "UPSTREAM_DOWN" });
  const evalRunId = randomUUID();
  try {
    await client.startEvaluation({ kind: "system", actor: "system:evaluation-start" }, { evalRunId, modelVersionId: body.modelVersionId, evalSetId, triggeredBy }, { timeoutMs: 5000 });
  } catch (e) {
    if (e instanceof AnalyticsError && e.code === "EVALUATION_RUN_IN_PROGRESS") {
      throw new EvaluationError(409, "EVALUATION_RUN_IN_PROGRESS", "an evaluation of this version on this set is already running");
    }
    if (e instanceof AnalyticsError && e.code === "NOT_FOUND") throw new EvaluationError(404, "NOT_FOUND", "model version or evaluation set not found");
    if (e instanceof AnalyticsError && e.code === "VALIDATION_ERROR") throw new EvaluationError(400, "VALIDATION_ERROR", "analytics rejected the request");
    throw new EvaluationError(503, "ANALYTICS_UNAVAILABLE", "analytics service unavailable", { retryAfterS: 30, reason: "UPSTREAM_DOWN" });
  }
  const run = await getRun(deps.pool, evalRunId);
  if (!run) throw new EvaluationError(503, "ANALYTICS_UNAVAILABLE", "analytics accepted the run but did not record it", { retryAfterS: 30, reason: "UPSTREAM_DOWN" });
  return run;
}

/** §6.2-c, T-ER-03: RUNNING → ABORTED; a finished run never changes (409 CONFLICT). */
export async function cancelRun(pool: Pool, evalRunId: string): Promise<RunDto> {
  const u = await pool.query(
    `UPDATE kavach.evaluation_run SET status = 'ABORTED', finished_at = now() WHERE eval_run_id = $1 AND status = 'RUNNING' RETURNING eval_run_id`,
    [evalRunId],
  );
  if (u.rowCount === 0) {
    const s = (await pool.query(`SELECT status FROM kavach.evaluation_run WHERE eval_run_id = $1`, [evalRunId])).rows[0];
    if (!s) throw new EvaluationError(404, "NOT_FOUND", "evaluation run not found");
    throw new EvaluationError(409, "CONFLICT", `evaluation run already ${String(s.status).toLowerCase()}`);
  }
  return (await getRun(pool, evalRunId)) as RunDto;
}

/** D-3 transition rules computed in code (the harness / recorder assert the SQL function returned the same). */
export function expectedTransitions(statusBefore: string, passed: boolean, otherApproved: boolean, hasRetired: boolean): { after: string; transitions: string[] } {
  if (passed && statusBefore === "CANDIDATE") return { after: "APPROVED", transitions: [...(otherApproved ? ["T-MV-03"] : []), "T-MV-01"] };
  if (!passed && statusBefore === "CANDIDATE") return { after: "REJECTED", transitions: ["T-MV-02"] };
  if (!passed && statusBefore === "APPROVED") return { after: "REJECTED", transitions: ["T-MV-04", ...(hasRetired ? ["T-MV-05"] : [])] };
  return { after: statusBefore, transitions: [] };
}
