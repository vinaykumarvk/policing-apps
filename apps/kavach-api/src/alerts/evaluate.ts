// Alert-rule evaluation (LLD FR-011 §9.1, D-7..D-10; SM-ALERT creation; AT-FR011-05/06).
// A rule counts DISTINCT FIRs registered in (now − window, now] at or below its area node (area_path, else node_path),
// matching any of its crime heads (code or top-level head, D-8) and, when set, inside its custom polygon. count ≥ threshold
// raises ONE alert per IST-aligned bucket of the window length (UNIQUE (rule_id, window_from) → ON CONFLICT DO NOTHING).
// alert.node_path = coalesce(area_path, node_path) (AMB-16: rule node = rule area).
import type { Pool, PoolClient } from "pg";
import type { FirEventRow } from "../events/alert-hook";

type Db = Pick<Pool | PoolClient, "query">;

export interface CandidateRule {
  rule_id: string;
  window_minutes: number;
  threshold: number;
  alert_node: string;
}

/** Enabled rules an event can affect (§9.1 candidate query). NONE-precision events still match rules without area_geom. */
export async function candidateRules(db: Db, row: Pick<FirEventRow, "node_path" | "crime_head_cd" | "lon" | "lat">): Promise<CandidateRule[]> {
  const r = await db.query(
    `SELECT r.rule_id, r.window_minutes, r.threshold, coalesce(r.area_path, r.node_path)::text AS alert_node
       FROM kavach.alert_rule r
      WHERE r.enabled AND $1::ltree <@ coalesce(r.area_path, r.node_path)
        AND ($2::varchar = ANY (r.crime_heads) OR split_part($2::varchar, '_', 1) = ANY (r.crime_heads))
        AND (r.area_geom IS NULL OR ($3::float8 IS NOT NULL AND ST_Covers(r.area_geom, ST_SetSRID(ST_MakePoint($3::float8, $4::float8), 4326))))`,
    [row.node_path, row.crime_head_cd, row.lon, row.lat],
  );
  return r.rows;
}

/** Raise for one rule at the transaction time; returns the new alert id, or null (below threshold / bucket already raised). */
export async function raiseForRule(db: Db, ruleId: string): Promise<{ alertId: string; observed: number } | null> {
  const r = await db.query(
    `WITH c AS (
       SELECT count(DISTINCT e.fir_id)::int AS observed
         FROM analytics.fir_event e JOIN kavach.alert_rule r ON r.rule_id = $1
        WHERE e.registered_at_utc > now() - make_interval(mins => r.window_minutes) AND e.registered_at_utc <= now()
          AND e.node_path <@ coalesce(r.area_path, r.node_path)
          AND (e.crime_head_cd = ANY (r.crime_heads) OR split_part(e.crime_head_cd, '_', 1) = ANY (r.crime_heads))
          AND (r.area_geom IS NULL OR ST_Covers(r.area_geom, e.geom)))
     INSERT INTO kavach.alert (source, rule_id, node_path, crime_head_cd, observed_count, window_from, window_to)
     SELECT 'RULE', r.rule_id, coalesce(r.area_path, r.node_path),
            CASE WHEN cardinality(r.crime_heads) = 1 THEN r.crime_heads[1] END, c.observed,
            to_timestamp(floor((extract(epoch FROM now()) + 19800) / (r.window_minutes * 60)) * (r.window_minutes * 60) - 19800),
            to_timestamp(floor((extract(epoch FROM now()) + 19800) / (r.window_minutes * 60)) * (r.window_minutes * 60) - 19800)
              + make_interval(mins => r.window_minutes)
       FROM kavach.alert_rule r, c
      WHERE r.rule_id = $1 AND r.enabled AND c.observed >= r.threshold
     ON CONFLICT (rule_id, window_from) DO NOTHING
     RETURNING alert_id, observed_count`,
    [ruleId],
  );
  const row = r.rows[0];
  return row ? { alertId: row.alert_id, observed: row.observed_count } : null;
}

export type AlertLog = (message: string, fields?: Record<string, unknown>) => void;
