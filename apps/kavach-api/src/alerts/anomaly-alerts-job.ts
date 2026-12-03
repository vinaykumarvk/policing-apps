// Worker job `anomaly-alerts` (LLD FR-011 §9.2, D-11; FR-010 §6.3 hand-off; AC-010-3). One source = 'ANOMALY' alert per
// flagged (station, top head, IST week) of the serving anomaly_iforest version over the last 4 weeks, at the station node,
// window = the IST week; de-duplicated by ux_alert_anomaly. No APPROVED version → NO_APPROVED_MODEL logged, nothing raised.
import type { Pool } from "pg";
import type { WorkerContext, WorkerJob } from "../worker/job-registry";
import { addDays, istWeekStart } from "../geo/time";

export async function raiseAnomalyAlerts(pool: Pool, now: Date, log?: WorkerContext["log"]): Promise<number> {
  const v = await pool.query(
    "SELECT model_version_id FROM kavach.model_version WHERE model_name = 'anomaly_iforest' AND status = 'APPROVED' ORDER BY created_at DESC LIMIT 1",
  );
  const version: string | undefined = v.rows[0]?.model_version_id;
  if (!version) {
    log?.info("anomaly-alerts skipped", { code: "NO_APPROVED_MODEL" });
    return 0;
  }
  const from = addDays(istWeekStart(now), -28);
  const r = await pool.query(
    `INSERT INTO kavach.alert (source, rule_id, node_path, crime_head_cd, observed_count, window_from, window_to)
     SELECT 'ANOMALY', NULL, ss.node_path, ar.crime_head_cd,
            (SELECT sum(w.fir_count)::int FROM analytics.mv_weekly_node_counts w
              WHERE w.week_start = ar.week_start AND w.node_path = ss.node_path AND split_part(w.crime_head_cd, '_', 1) = ar.crime_head_cd),
            (ar.week_start::timestamp AT TIME ZONE 'Asia/Kolkata'), ((ar.week_start + 7)::timestamp AT TIME ZONE 'Asia/Kolkata')
       FROM analytics.anomaly_result ar JOIN kavach.station_scope ss ON ss.ps_cd = ar.ps_cd
      WHERE ar.model_version_id = $1 AND ar.is_anomaly AND ar.week_start >= $2::date
     ON CONFLICT (node_path, crime_head_cd, window_from) WHERE source = 'ANOMALY' DO NOTHING
     RETURNING alert_id`,
    [version, from],
  );
  const n = r.rowCount ?? 0;
  if (n > 0) log?.info("METRIC", { metric: "kavach_alerts_raised_total", source: "ANOMALY", count: n });
  return n;
}

export const anomalyAlertsJob: WorkerJob = {
  name: "anomaly-alerts",
  intervalMs: 900_000,
  runOnStart: true,
  async run(ctx) {
    await raiseAnomalyAlerts(ctx.pool, new Date(), ctx.log);
  },
};
