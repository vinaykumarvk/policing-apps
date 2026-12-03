// Worker job `patrol-plan-schedule` (LLD FR-014 §5.1a, D-17; integration-map schedules A-7). Every 15 min, worker login
// kavach_worker: for each district of kavach.station_scope, the NEXT shift whose start lies within the next 2 h and that
// has no live plan (D-9) gets a plan requested by the scheduler (`requested_by = system:kavach:patrol-scheduler`,
// analytics actor `system:patrol-scheduler` at state level, SR-SERVICE-SCOPE) — steps 3–7 of §5.1 through the same
// createPlan. ANALYTICS_UNAVAILABLE / CONFLICT / an unknown district → log PATROL_SCHEDULE_SKIPPED and continue. Every
// created plan is audited as recommendation.create by the scheduler. No user-visible route.
import { createAuditWriter } from "../audit";
import { analyticsClientFromEnv, type AnalyticsClient } from "../analytics/client";
import type { WorkerJob } from "../worker/job-registry";
import { SCHEDULER_ANALYTICS_ACTOR, SCHEDULER_REQUESTER } from "./constants";
import { createPlan } from "./create";
import { RecoHttpError } from "./payload";
import { livePlan } from "./read";
import { currentShift, nextShift, shiftWindow } from "./shift";

export const PATROL_SCHEDULE_JOB = "patrol-plan-schedule";
export const PATROL_SCHEDULE_INTERVAL_MS = 15 * 60_000;
export const PATROL_SCHEDULE_LEAD_MS = 2 * 3_600_000;

export interface PatrolScheduleDeps {
  client?: () => AnalyticsClient | null;
  now?: () => Date;
}

export function createPatrolScheduleJob(deps: PatrolScheduleDeps = {}): WorkerJob {
  const clock = deps.now ?? (() => new Date());
  const clientOf = deps.client ?? (() => analyticsClientFromEnv());
  return {
    name: PATROL_SCHEDULE_JOB,
    intervalMs: PATROL_SCHEDULE_INTERVAL_MS,
    async run({ pool, log }) {
      const now = clock();
      const cur = currentShift(now);
      const next = nextShift(cur.shiftDate, cur.shift);
      const lead = shiftWindow(next.shiftDate, next.shift).startUtc.getTime() - now.getTime();
      if (lead <= 0 || lead > PATROL_SCHEDULE_LEAD_MS) return;
      const audit = createAuditWriter((text, params) => pool.query(text, params));
      const districts = await pool.query("SELECT DISTINCT district_path::text AS d FROM kavach.station_scope ORDER BY 1");
      const analytics = clientOf();
      let created = 0;
      for (const { d } of districts.rows as Array<{ d: string }>) {
        if (await livePlan(pool, d, next.shiftDate, next.shift)) continue;
        try {
          const c = await createPlan(
            { districtPath: d, shiftDate: next.shiftDate, shift: next.shift },
            { pool, analytics, now, requestedBy: SCHEDULER_REQUESTER, caller: { kind: "system", actor: SCHEDULER_ANALYTICS_ACTOR } },
          );
          created++;
          await audit({
            actorUserId: SCHEDULER_REQUESTER,
            action: "recommendation.create",
            resource: `recommendation:${c.recommendationId}`,
            scopePaths: ["ap"],
            outcome: "ALLOWED",
            detail: { recommendationId: c.recommendationId, outputId: c.outputId, districtPath: d, shiftDate: next.shiftDate, shift: next.shift, areas: c.areas },
          });
        } catch (e) {
          const code = e instanceof RecoHttpError ? e.code : ((e as { code?: string }).code ?? "INTERNAL_ERROR");
          const reason = e instanceof RecoHttpError ? (e.extra.reason ?? (e.extra.details?.noCandidateCells ? "NO_CANDIDATE_CELLS" : null)) : null;
          log.warn("PATROL_SCHEDULE_SKIPPED", { job: PATROL_SCHEDULE_JOB, districtPath: d, shiftDate: next.shiftDate, shift: next.shift, code, reason });
        }
      }
      log.info("METRIC", { metric: "patrol_plans_scheduled_total", job: PATROL_SCHEDULE_JOB, created, shiftDate: next.shiftDate, shift: next.shift });
    },
  };
}

export const patrolScheduleJob: WorkerJob = createPatrolScheduleJob();
