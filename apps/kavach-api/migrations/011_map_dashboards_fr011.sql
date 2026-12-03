-- kavach-api migration 011 — crime map, alerts and role dashboards (LLD FR-011 §3.2, A-7; DATA_MODEL §8 F-014, F-018).
-- After 010; idempotent. On a database built from 001_kavach_schema.sql (byte copy of data-model/schema-kavach.sql, which
-- already carries A-7) every statement is a no-op; the FR-011 objects stay declared in their own migration as the LLD
-- lists them. Grants: 012_runtime_roles_fr012.sql + migrations-grants/grants.sql (the runtime roles start in 012; CAV-B05).
-- The dashboard MVs carry no RLS: every reader filters node_path <@ ANY(scope) in the API (DATA_MODEL §13 open item 5).

-- D-1: KPI and grid facts (F-014). New columns appended at the end of the table.
ALTER TABLE analytics.fir_event ADD COLUMN IF NOT EXISTS fir_status_cd       varchar(4);
ALTER TABLE analytics.fir_event ADD COLUMN IF NOT EXISTS final_report_at_utc timestamptz;
ALTER TABLE analytics.fir_event ADD COLUMN IF NOT EXISTS arrest_at_utc       timestamptz[] NOT NULL DEFAULT '{}';
ALTER TABLE analytics.fir_event ADD COLUMN IF NOT EXISTS h3_r7               varchar(15);
ALTER TABLE analytics.fir_event ADD COLUMN IF NOT EXISTS h3_r8               varchar(15);
-- the view's '*' was expanded at creation; re-create so it exposes the appended columns (same column order + new tail)
CREATE OR REPLACE VIEW analytics.fir_current AS
SELECT DISTINCT ON (fir_id) * FROM analytics.fir_event ORDER BY fir_id, record_version DESC;

-- D-4
CREATE TABLE IF NOT EXISTS kavach.hierarchy_node_ref (
  node_path  ltree        PRIMARY KEY,
  level      varchar(16)  NOT NULL CHECK (level IN ('STATE','RANGE','COMMISSIONERATE','DISTRICT','SUB_DIVISION','CIRCLE','POLICE_STATION','STATEWIDE_UNIT')),
  code       varchar(16)  NOT NULL,
  name_en    text         NOT NULL,
  name_te    text         NOT NULL,
  ps_cd      varchar(12),
  source     text         NOT NULL,
  loaded_at  timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_hnr_path ON kavach.hierarchy_node_ref USING gist (node_path);
CREATE INDEX IF NOT EXISTS ix_hnr_level ON kavach.hierarchy_node_ref (level);

-- D-2: dashboard / grid source (one row per current FIR)
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_fir_kpi AS
SELECT fir_id, record_version, registered_at_utc, ps_cd, node_path, crime_head_cd,
       split_part(crime_head_cd, '_', 1) AS top_head, geo_precision, geom,
       fir_status_cd, final_report_at_utc, arrest_at_utc, h3_r7, h3_r8
  FROM analytics.fir_current
WITH NO DATA;
CREATE UNIQUE INDEX IF NOT EXISTS ux_mv_fir_kpi ON analytics.mv_fir_kpi (fir_id);
CREATE INDEX IF NOT EXISTS ix_mv_fir_kpi_path ON analytics.mv_fir_kpi USING gist (node_path);
CREATE INDEX IF NOT EXISTS ix_mv_fir_kpi_reg ON analytics.mv_fir_kpi (registered_at_utc);
CREATE INDEX IF NOT EXISTS ix_mv_fir_kpi_geom ON analytics.mv_fir_kpi USING gist (geom);

-- D-3: IST Monday weeks per station node and leaf head
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_weekly_node_counts AS
SELECT (date_trunc('week', registered_at_utc AT TIME ZONE 'Asia/Kolkata'))::date AS week_start,
       node_path, crime_head_cd, count(*)::int AS fir_count
  FROM analytics.fir_current
 GROUP BY 1, 2, 3
WITH NO DATA;
CREATE UNIQUE INDEX IF NOT EXISTS ux_mv_wnc ON analytics.mv_weekly_node_counts (week_start, node_path, crime_head_cd);
CREATE INDEX IF NOT EXISTS ix_mv_wnc_path ON analytics.mv_weekly_node_counts USING gist (node_path);

CREATE TABLE IF NOT EXISTS analytics.mv_refresh_log (mv_name text PRIMARY KEY, refreshed_at timestamptz NOT NULL);

CREATE OR REPLACE FUNCTION analytics.refresh_kpi_views() RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = analytics, pg_temp AS $$
DECLARE t timestamptz := clock_timestamp(); v text;
BEGIN
  FOREACH v IN ARRAY ARRAY['mv_fir_kpi','mv_weekly_node_counts'] LOOP
    IF (SELECT ispopulated FROM pg_matviews WHERE schemaname = 'analytics' AND matviewname = v) THEN
      EXECUTE format('REFRESH MATERIALIZED VIEW CONCURRENTLY analytics.%I', v);
    ELSE
      EXECUTE format('REFRESH MATERIALIZED VIEW analytics.%I', v);
    END IF;
    INSERT INTO analytics.mv_refresh_log (mv_name, refreshed_at) VALUES (v, t)
    ON CONFLICT (mv_name) DO UPDATE SET refreshed_at = EXCLUDED.refreshed_at;
  END LOOP;
  RETURN t;
END $$;
REVOKE ALL ON FUNCTION analytics.refresh_kpi_views() FROM PUBLIC;

-- FR-010's refresh-weekly-mv job runs as the analytics login, which does not own the MV (amendment A-9 to FR-010)
CREATE OR REPLACE FUNCTION analytics.refresh_weekly_counts() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = analytics, pg_temp AS $$
BEGIN
  IF (SELECT ispopulated FROM pg_matviews WHERE schemaname = 'analytics' AND matviewname = 'mv_weekly_counts') THEN
    REFRESH MATERIALIZED VIEW CONCURRENTLY analytics.mv_weekly_counts;
  ELSE
    REFRESH MATERIALIZED VIEW analytics.mv_weekly_counts;
  END IF;
END $$;
REVOKE ALL ON FUNCTION analytics.refresh_weekly_counts() FROM PUBLIC;

-- D-11: one anomaly alert per station × head × week
CREATE UNIQUE INDEX IF NOT EXISTS ux_alert_anomaly ON kavach.alert (node_path, crime_head_cd, window_from) WHERE source = 'ANOMALY';
CREATE INDEX IF NOT EXISTS ix_alert_status_raised ON kavach.alert (status, raised_at DESC, alert_id DESC);
CREATE INDEX IF NOT EXISTS ix_alert_rule_enabled ON kavach.alert_rule (enabled) WHERE enabled;
