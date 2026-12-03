// Worker job `risk-scoring` (LLD FR-010 §8, D-9; CAV-B09; integration-map INT-ANALYTICS schedules, A-9). Every 60 s;
// acts only when the IST clock is 02:00–02:59 and no successful run exists for the IST day (kavach.audit_event action
// `analytics.risk_score` with outcome ALLOWED — canonical action per auth-matrix AUTH-AN-004 / LLD FR-012 A-8).
//   1. AN-004 at state level as `system:risk-scoring` (timeout 600 000 ms). Failure → audit ERROR, log
//      ANALYTICS_UNAVAILABLE, retry on the next tick (until 02:59).
//   2. For each score ≥ threshold whose analytics.risk_score.output_id IS NULL, one transaction: lock the row, raise a
//      RISK_FLAG ai_output (SU-AI-SIGNOFF raiseOutput → status PENDING_REVIEW, the FR-012 gate), link it with
//      `UPDATE … SET output_id … WHERE output_id IS NULL`; 0 rows → ROLLBACK (another run linked it). A failing raise is
//      logged with its mapped code and the person is skipped.
//   3. One audit event {modelVersionId, scored, raised}.
// Runs as kavach_worker (SELECT, UPDATE (output_id) on analytics.risk_score; ai_signoff_runtime for the raise). Serving code
// reads risk scores only through analytics.v_risk_score_usable (review rule R-1). No person reference is logged.
import type { PoolClient } from "pg";
import { raiseOutput } from "@puda/ai-signoff";
import { createAuditWriter } from "../audit";
import type { WorkerJob } from "../worker/job-registry";
import { AnalyticsError, analyticsClientFromEnv, type AnalyticsClient, type RiskScoreResponse } from "./client";

export const RISK_SCORING_JOB = "risk-scoring";
export const RISK_SCORING_INTERVAL_MS = 60_000;
export const RISK_SCORING_TIMEOUT_MS = 600_000;
export const RISK_AUDIT_ACTION = "analytics.risk_score";
export const RISK_ACTOR = "system:risk-scoring" as const;
export const RISK_NODE = "ap";

/** IST calendar date (YYYY-MM-DD) and hour of an instant. */
export function istClock(d: Date): { date: string; hour: number } {
  const ist = new Date(d.getTime() + 5.5 * 3600_000);
  return { date: ist.toISOString().slice(0, 10), hour: ist.getUTCHours() };
}

export interface RiskScoringDeps {
  client?: () => AnalyticsClient | null;
  now?: () => Date;
}

type Log = { info: (m: string, f?: Record<string, unknown>) => void; warn: (m: string, f?: Record<string, unknown>) => void; error: (m: string, f?: Record<string, unknown>) => void };

async function raiseAndLink(c: PoolClient, resp: RiskScoreResponse, s: RiskScoreResponse["scores"][number]): Promise<boolean> {
  await c.query("BEGIN");
  try {
    const row = await c.query(
      "SELECT output_id FROM analytics.risk_score WHERE model_version_id = $1 AND person_ref = $2 FOR UPDATE",
      [resp.modelVersionId, s.personRef],
    );
    if (!row.rowCount || row.rows[0].output_id !== null) {
      await c.query("ROLLBACK");
      return false; // no stored score, or already linked
    }
    const modelRef = resp.modelName && resp.version ? `${resp.modelName}@${resp.version}` : `risk@${resp.modelVersionId}`;
    const { outputId } = await raiseOutput(c, {
      app: "kavach",
      outputType: "RISK_FLAG",
      subjectRef: `risk_score:${resp.modelVersionId}:${s.personRef}`,
      nodePath: s.nodePath,
      payload: { personRef: s.personRef, score: s.score, modelVersionId: resp.modelVersionId, label: "synthetic" },
      explanation: { contributions: s.contributions, threshold: resp.threshold },
      modelRef,
      requestedBy: RISK_ACTOR,
    });
    const upd = await c.query(
      "UPDATE analytics.risk_score SET output_id = $1 WHERE model_version_id = $2 AND person_ref = $3 AND output_id IS NULL",
      [outputId, resp.modelVersionId, s.personRef],
    );
    if (!upd.rowCount) {
      await c.query("ROLLBACK");
      return false;
    }
    await c.query("COMMIT");
    return true;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
}

export function createRiskScoringJob(deps: RiskScoringDeps = {}): WorkerJob {
  const clock = deps.now ?? (() => new Date());
  const clientOf = deps.client ?? (() => analyticsClientFromEnv());
  return {
    name: RISK_SCORING_JOB,
    intervalMs: RISK_SCORING_INTERVAL_MS,
    async run({ pool, log }) {
      const now = clock();
      const { date, hour } = istClock(now);
      if (hour !== 2) return;
      // the run's IST date is recorded in the audit detail (runDate), so "today" follows the job's clock
      const done = await pool.query(
        `SELECT 1 FROM kavach.audit_event
          WHERE action = $1 AND actor_user_id = $2 AND outcome = 'ALLOWED' AND detail->>'runDate' = $3 LIMIT 1`,
        [RISK_AUDIT_ACTION, RISK_ACTOR, date],
      );
      if (done.rowCount) return;
      const audit = createAuditWriter((text, params) => pool.query(text, params));
      const base = { actorUserId: RISK_ACTOR, action: RISK_AUDIT_ACTION, resource: `analytics:risk_score:${RISK_NODE}`, scopePaths: [RISK_NODE] };
      const client = clientOf();
      let resp: RiskScoreResponse;
      try {
        if (!client) throw new AnalyticsError("ANALYTICS_UNAVAILABLE", 503, "analytics not configured", "UPSTREAM_DOWN");
        resp = await client.riskScore({ kind: "system", actor: RISK_ACTOR }, { nodePath: RISK_NODE }, { timeoutMs: RISK_SCORING_TIMEOUT_MS });
      } catch (e) {
        const err = e as AnalyticsError;
        (log as Log).warn("ANALYTICS_UNAVAILABLE", { job: RISK_SCORING_JOB, code: err.code ?? "ANALYTICS_UNAVAILABLE", reason: err.reason ?? null });
        await audit({ ...base, outcome: "ERROR", detail: { runDate: date, code: err.code ?? "ANALYTICS_UNAVAILABLE", reason: err.reason ?? null } });
        return; // retried on the next tick within 02:00–02:59
      }
      let raised = 0;
      const failures: Record<string, number> = {};
      for (const s of resp.scores ?? []) {
        if (!(s.score >= resp.threshold)) continue;
        const c = await pool.connect();
        try {
          if (await raiseAndLink(c, resp, s)) raised++;
        } catch (e) {
          const code = (e as { code?: string }).code ?? "INTERNAL_ERROR";
          failures[code] = (failures[code] ?? 0) + 1;
          (log as Log).error("risk output raise failed", { job: RISK_SCORING_JOB, code });
        } finally {
          c.release();
        }
      }
      (log as Log).info("METRIC", { metric: "analytics_risk_raised_total", job: RISK_SCORING_JOB, raised, scored: resp.scores?.length ?? 0 });
      await audit({
        ...base,
        outcome: "ALLOWED",
        detail: { runDate: date, modelVersionId: resp.modelVersionId, scored: resp.scores?.length ?? 0, raised, ...(Object.keys(failures).length ? { failures } : {}) },
      });
    },
  };
}

export const riskScoringJob: WorkerJob = createRiskScoringJob();
