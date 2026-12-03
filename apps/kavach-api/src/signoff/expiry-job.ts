// FR-009 worker job `ai-output-expire` (LLD FR-012 §6, D-12; AC-012-5; SM-AI-OUTPUT T-AO-04). Every 300 000 ms, first
// run on start; the job registry already holds pg_try_advisory_xact_lock(hashtext('kavach.job.ai-output-expire')), so
// one replica sweeps per tick. Runs as kavach_worker (member of ai_signoff_runtime: UPDATE (status) on ai_output).
// Audit: one kavach.audit_event `ai_output.expire` {expired: n} when n > 0 (actor system:ai-output-expire).
import { expireDue } from "@puda/ai-signoff";
import { createAuditWriter } from "../audit";
import type { WorkerJob } from "../worker/job-registry";

export const AI_OUTPUT_EXPIRE_JOB = "ai-output-expire";
export const AI_OUTPUT_EXPIRE_INTERVAL_MS = 300_000;

export const aiOutputExpireJob: WorkerJob = {
  name: AI_OUTPUT_EXPIRE_JOB,
  intervalMs: AI_OUTPUT_EXPIRE_INTERVAL_MS,
  runOnStart: true,
  async run({ pool, log }) {
    const c = await pool.connect();
    try {
      const n = await expireDue(c);
      if (n > 0) {
        log.info("ai_output expiry sweep", { app: "kavach", expired: n, metric: "ai_output_expired_total" });
        await createAuditWriter((text, params) => pool.query(text, params))({
          actorUserId: "system:ai-output-expire",
          action: "ai_output.expire",
          resource: "ai_output",
          scopePaths: [],
          outcome: "ALLOWED",
          detail: { expired: n },
        });
      }
    } finally {
      c.release();
    }
  },
};
