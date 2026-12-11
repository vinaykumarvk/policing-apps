// FR-009 worker job `evaluation-watchdog` (LLD FR-013 §6.3; SM-EVALUATION-RUN T-ER-03, actor kavach-api worker; UX
// Q-017 stuck runs). Every 300 000 ms (first run on start): RUNNING runs older than EVALUATION_RUN_TIMEOUT_S (default
// 3600, integer 300..86400 — validated at worker start, FATAL naming the variable) → ABORTED, one audit
// `evaluation.abort` per run (actor system:evaluation-watchdog, detail {reason: TIMEOUT}) and a warn log
// EVALUATION_RUN_ABORTED. Runs as kavach_worker (SELECT + UPDATE (status, finished_at) on evaluation_run).
import { createAuditWriter, txClient } from "../audit";
import type { WorkerJob } from "../worker/job-registry";

export const EVALUATION_WATCHDOG_JOB = "evaluation-watchdog";
export const EVALUATION_WATCHDOG_INTERVAL_MS = 300_000;
export const EVALUATION_RUN_TIMEOUT_DEFAULT_S = 3600;

/** EVALUATION_RUN_TIMEOUT_S: integer 300..86400 (default 3600); anything else → FATAL naming the variable. */
export function evaluationRunTimeoutS(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.EVALUATION_RUN_TIMEOUT_S;
  if (raw === undefined || raw === "") return EVALUATION_RUN_TIMEOUT_DEFAULT_S;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < 300 || Number(raw) > 86400) {
    throw new Error("FATAL: EVALUATION_RUN_TIMEOUT_S must be an integer 300..86400");
  }
  return Number(raw);
}

export function createEvaluationWatchdogJob(deps: { timeoutS?: () => number } = {}): WorkerJob {
  return {
    name: EVALUATION_WATCHDOG_JOB,
    intervalMs: EVALUATION_WATCHDOG_INTERVAL_MS,
    runOnStart: true,
    async run({ pool, log }) {
      const timeout = (deps.timeoutS ?? (() => evaluationRunTimeoutS()))();
      // one transaction: the ABORTED updates and their evaluation.abort audit rows commit together (or not at all)
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const rows = (
          await client.query(
            `UPDATE kavach.evaluation_run SET status = 'ABORTED', finished_at = now()
              WHERE status = 'RUNNING' AND started_at < now() - make_interval(secs => $1)
             RETURNING eval_run_id::text AS id, model_version_id::text AS mv`,
            [timeout],
          )
        ).rows;
        const audit = createAuditWriter(txClient(client)); // rows + events join this transaction (savepoint)
        for (const r of rows) {
          await audit({
            actorUserId: "system:evaluation-watchdog",
            action: "evaluation.abort",
            resource: `evaluation_run:${r.id}`,
            scopePaths: [],
            outcome: "ALLOWED",
            detail: { reason: "TIMEOUT" },
          });
        }
        await client.query("COMMIT");
        for (const r of rows) log.warn("EVALUATION_RUN_ABORTED", { evalRunId: r.id, modelVersionId: r.mv, by: "watchdog", timeoutS: timeout });
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
  };
}

export const evaluationWatchdogJob: WorkerJob = createEvaluationWatchdogJob();
