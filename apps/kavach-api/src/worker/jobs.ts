// Worker job list (LLD FR-009 §8, D-S10). FR-011 ("alert-rule-sweep"), FR-012 ("ai-output-expire") and FR-013
// ("evaluation-watchdog") append their job objects here; startWorker registers every entry.
import type { WorkerJob } from "./job-registry";

export const WORKER_JOBS: WorkerJob[] = [];
