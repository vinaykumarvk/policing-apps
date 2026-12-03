// Worker job list (LLD FR-009 §8, D-S10). FR-011 ("alert-rule-sweep"), FR-012 ("ai-output-expire") and FR-013
// ("evaluation-watchdog") append their job objects here; startWorker registers every entry.
import type { WorkerJob } from "./job-registry";
import { aiOutputExpireJob } from "../signoff/expiry-job";
import { riskScoringJob } from "../analytics/risk-raise";
import { evaluationWatchdogJob } from "../evaluation/watchdog-job";

export const WORKER_JOBS: WorkerJob[] = [
  aiOutputExpireJob, // FR-012 §6 / D-12 (AC-012-5)
  riskScoringJob, // FR-010 §8 / D-9 (CAV-B09): AN-004 at 02:00 IST, RISK_FLAG outputs raised + linked
  evaluationWatchdogJob, // FR-013 §6.3 (T-ER-03, UX Q-017): RUNNING runs older than EVALUATION_RUN_TIMEOUT_S → ABORTED
];
