// Worker job `alert-auto-close` (LLD FR-011 §9.5; SM-ALERT T-AL-04 OPEN→CLOSED, T-AL-05 ACKNOWLEDGED→CLOSED, actor 'system').
// Last activity = latest of raised_at, acknowledged_at and the newest matching FIR registered after the alert was raised
// (rule alerts: the rule's area/heads/polygon; anomaly alerts: the station node and top head). Alerts whose last activity
// is ALERT_AUTO_CLOSE_DAYS (1..90, default 7) or more ago are closed by 'system', one audit row each, in one transaction.
import type { Pool } from "pg";
import type { WorkerContext, WorkerJob } from "../worker/job-registry";
import { enqueueKavachAudit } from "../events/audit-events";
import { kickOutboxRelay } from "../events/outbox-relay";

/** ALERT_AUTO_CLOSE_DAYS (env-contract): integer 1..90, default 7; anything else → FATAL naming the variable. */
export function alertAutoCloseDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ALERT_AUTO_CLOSE_DAYS;
  if (raw === undefined || raw === "") return 7;
  if (!/^\d{1,2}$/.test(raw.trim()) || Number(raw) < 1 || Number(raw) > 90) throw new Error("FATAL: ALERT_AUTO_CLOSE_DAYS must be 1..90");
  return Number(raw);
}

export async function autoCloseAlerts(pool: Pool, days: number): Promise<Array<{ alertId: string; lastActivity: Date }>> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await c.query(
      `WITH cand AS (
         SELECT a.alert_id,
                greatest(a.raised_at, coalesce(a.acknowledged_at, a.raised_at),
                  coalesce((SELECT max(e.registered_at_utc) FROM analytics.fir_event e
                             WHERE e.registered_at_utc > a.raised_at
                               AND ((a.source = 'RULE' AND e.node_path <@ coalesce(r.area_path, r.node_path)
                                     AND (e.crime_head_cd = ANY (r.crime_heads) OR split_part(e.crime_head_cd, '_', 1) = ANY (r.crime_heads))
                                     AND (r.area_geom IS NULL OR ST_Covers(r.area_geom, e.geom)))
                                 OR (a.source = 'ANOMALY' AND e.node_path <@ a.node_path AND split_part(e.crime_head_cd, '_', 1) = a.crime_head_cd))),
                           a.raised_at)) AS last_activity
           FROM kavach.alert a LEFT JOIN kavach.alert_rule r ON r.rule_id = a.rule_id
          WHERE a.status IN ('OPEN','ACKNOWLEDGED'))
       UPDATE kavach.alert a SET status = 'CLOSED', closed_by = 'system', closed_at = now()
         FROM cand
        WHERE a.alert_id = cand.alert_id AND a.status IN ('OPEN','ACKNOWLEDGED')
          AND cand.last_activity <= now() - make_interval(days => $1::int)
       RETURNING a.alert_id, a.node_path::text AS node_path, cand.last_activity`,
      [days],
    );
    for (const row of r.rows as Array<{ alert_id: string; node_path: string; last_activity: Date }>) {
      const a = await c.query(
        `INSERT INTO kavach.audit_event (actor_user_id, action, resource, scope_paths, outcome, request_id, detail)
         VALUES ('system', 'alert.auto_close', $1, ARRAY[$2]::ltree[], 'ALLOWED', NULL, $3::jsonb) RETURNING audit_id`,
        [`alert:${row.alert_id}`, row.node_path, JSON.stringify({ lastActivityAt: row.last_activity.toISOString(), days })],
      );
      // ADR-006 D-P4-4: the row's audit.event.v1 in the same transaction
      await enqueueKavachAudit(c, {
        auditId: String(a.rows[0].audit_id),
        actorUserId: "system",
        action: "alert.auto_close",
        resource: `alert:${row.alert_id}`,
        scopePaths: [row.node_path],
        outcome: "ALLOWED",
      });
    }
    await c.query("COMMIT");
    if (r.rows.length > 0) kickOutboxRelay();
    return r.rows.map((x: { alert_id: string; last_activity: Date }) => ({ alertId: x.alert_id, lastActivity: x.last_activity }));
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export const alertAutoCloseJob: WorkerJob = {
  name: "alert-auto-close",
  intervalMs: 3_600_000,
  runOnStart: false,
  async run(ctx: WorkerContext) {
    const closed = await autoCloseAlerts(ctx.pool, alertAutoCloseDays());
    if (closed.length > 0) ctx.log.info("alerts auto-closed", { count: closed.length });
  },
};
