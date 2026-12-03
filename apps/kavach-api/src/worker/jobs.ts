// Worker job list (LLD FR-009 §8, D-S10). FR-011 ("kpi-views-refresh", "alert-rule-sweep", "anomaly-alerts",
// "alert-auto-close"; LLD FR-011 §9.6, A-11), FR-012 ("ai-output-expire") and FR-013 ("evaluation-watchdog") append their
// job objects here; startWorker registers every entry.
import type { WorkerJob } from "./job-registry";
import { aiOutputExpireJob } from "../signoff/expiry-job";
import { riskScoringJob } from "../analytics/risk-raise";
import { evaluationWatchdogJob } from "../evaluation/watchdog-job";
import { alertRuleSweepJob, kpiViewsRefreshJob } from "../alerts/rule-sweep-job";
import { anomalyAlertsJob } from "../alerts/anomaly-alerts-job";
import { alertAutoCloseJob } from "../alerts/auto-close-job";
import { patrolScheduleJob } from "../recommendations/schedule-job";

export const WORKER_JOBS: WorkerJob[] = [
  aiOutputExpireJob, // FR-012 §6 / D-12 (AC-012-5)
  riskScoringJob, // FR-010 §8 / D-9 (CAV-B09): AN-004 at 02:00 IST, RISK_FLAG outputs raised + linked
  evaluationWatchdogJob, // FR-013 §6.3 (T-ER-03, UX Q-017): RUNNING runs older than EVALUATION_RUN_TIMEOUT_S → ABORTED
  kpiViewsRefreshJob, // FR-011 §9.6 / D-2: dashboard MVs every 5 min (NFR-3)
  alertRuleSweepJob, // FR-011 §9.1: every enabled rule every 5 min (AT-FR011-06)
  anomalyAlertsJob, // FR-011 §9.2 / D-11: ANOMALY alerts every 15 min
  alertAutoCloseJob, // FR-011 §9.5: SM-ALERT T-AL-04/05 hourly, actor 'system'
  patrolScheduleJob, // FR-014 §5.1a / D-17: next shift's patrol plan per district every 15 min (requester = scheduler)
];
