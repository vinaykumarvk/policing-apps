// lld/FR-011-tests.md "SQL invariants (0 rows after every INT test)".
import type pg from "pg";

export const FR011_INVARIANTS: Record<string, string> = {
  "alert stamps consistent with status": `SELECT alert_id FROM kavach.alert WHERE (status = 'ACKNOWLEDGED' AND (acknowledged_by IS NULL OR acknowledged_at IS NULL))
     OR (status = 'CLOSED' AND (closed_by IS NULL OR closed_at IS NULL)) OR (status = 'OPEN' AND closed_at IS NOT NULL)`,
  "rule alerts at the rule area node; anomaly alerts without rule": `SELECT a.alert_id FROM kavach.alert a LEFT JOIN kavach.alert_rule r ON r.rule_id = a.rule_id
     WHERE (a.source = 'RULE' AND (r.rule_id IS NULL OR a.node_path <> coalesce(r.area_path, r.node_path)))
        OR (a.source = 'ANOMALY' AND a.rule_id IS NOT NULL)`,
  "no rule alert below threshold; window length = rule window": `SELECT a.alert_id FROM kavach.alert a JOIN kavach.alert_rule r USING (rule_id)
     WHERE a.observed_count < r.threshold OR a.window_to - a.window_from <> make_interval(mins => r.window_minutes)`,
  "rule areas inside rule nodes": "SELECT rule_id FROM kavach.alert_rule WHERE area_path IS NOT NULL AND NOT (area_path <@ node_path)",
  "every scoped station has a hierarchy reference": `SELECT ss.ps_cd FROM kavach.station_scope ss LEFT JOIN kavach.hierarchy_node_ref h ON h.node_path = ss.node_path WHERE h.node_path IS NULL`,
};

/** MV invariant: only meaningful right after a refresh. */
export const MV_INVARIANT = `(SELECT fir_id, record_version FROM analytics.fir_current EXCEPT SELECT fir_id, record_version FROM analytics.mv_fir_kpi)
  UNION ALL (SELECT fir_id, record_version FROM analytics.mv_fir_kpi EXCEPT SELECT fir_id, record_version FROM analytics.fir_current)`;

export async function invariantViolations(db: pg.Pool, withMv = false): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [name, sql] of Object.entries(FR011_INVARIANTS)) {
    const n = (await db.query(sql)).rowCount ?? 0;
    if (n) out[name] = n;
  }
  if (withMv) {
    const n = (await db.query(MV_INVARIANT)).rowCount ?? 0;
    if (n) out["mv_fir_kpi equals fir_current"] = n;
  }
  return out;
}
