-- kavach-api migration 012 — kavach runtime group roles and the CAV-B09 grant split (LLD FR-012 §3.3, D-15; CAV-B05, CAV-B09).
-- After 011 (kavach migrations 0NN >= 002 run sorted after packages/ai-signoff 001 + 003); idempotent; grants only — no table,
-- no data. The same statements are part of data-model/schema-roles.sql "kavach runtime" (A-11), which
-- migrations-grants/grants.sql re-applies on every migrate run; this file makes them part of the recorded migration history.
-- Role names are fixed for every kavach LLD: api-mode routes → kavach_api_runtime, worker jobs → kavach_worker_runtime,
-- services/analytics → kavach_analytics_runtime. The deploy (LLD FR-015 WP-6) creates the LOGIN roles kavach_api /
-- kavach_worker / kavach_analytics and grants one group each.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_api_runtime') THEN CREATE ROLE kavach_api_runtime NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_worker_runtime') THEN CREATE ROLE kavach_worker_runtime NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_analytics_runtime') THEN CREATE ROLE kavach_analytics_runtime NOLOGIN; END IF;
END $$;
GRANT ai_signoff_runtime TO kavach_api_runtime, kavach_worker_runtime;
GRANT ai_signoff_signer TO kavach_api_runtime;                                -- AM-012-1: only the API signs (AMB-17)
GRANT SELECT ON ai_output, ai_output_type, ai_signoff TO kavach_analytics_runtime;     -- v_risk_score_usable / reads only; never writes the gate
GRANT USAGE ON SCHEMA kavach, analytics TO kavach_api_runtime, kavach_worker_runtime, kavach_analytics_runtime;
-- objects of migrations 009 (the grants paragraph that follows migration 009 in LLD FR-009) and 010 (LLD FR-010 §3.2 grants), applied here because the roles start here
GRANT SELECT, INSERT, UPDATE ON kavach.station_scope, kavach.connector_cursor TO kavach_worker_runtime;
GRANT SELECT, INSERT ON kavach.consumed_event, analytics.fir_event, analytics.fir_accused_event TO kavach_worker_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON connector_dead_letter TO kavach_worker_runtime;
GRANT SELECT ON analytics.trend_component TO kavach_api_runtime;
GRANT SELECT ON analytics.fir_event, analytics.fir_current, analytics.fir_accused_event, analytics.fir_accused_current,
                kavach.station_scope TO kavach_analytics_runtime;
GRANT SELECT, INSERT, DELETE ON analytics.hotspot_result, analytics.forecast_result, analytics.anomaly_result, analytics.risk_score,
                analytics.trend_component TO kavach_analytics_runtime;
GRANT UPDATE (score, contributions, node_path, computed_at) ON analytics.risk_score TO kavach_analytics_runtime;   -- AN-004 upsert, never output_id
GRANT SELECT, INSERT, UPDATE ON kavach.model_version TO kavach_analytics_runtime;
-- objects of migration 011: the grant block printed in LLD FR-011 §3.2 is appended verbatim here
GRANT SELECT ON analytics.fir_event, analytics.fir_current, analytics.mv_fir_kpi, analytics.mv_weekly_node_counts, analytics.mv_refresh_log,
                analytics.hotspot_result, analytics.forecast_result, analytics.anomaly_result, analytics.trend_component, analytics.area_boundary,
                kavach.hierarchy_node_ref, kavach.station_scope, kavach.model_version, kavach.recommendation, kavach.recommendation_area,
                kavach.recommendation_issue TO kavach_api_runtime;
GRANT SELECT, INSERT, UPDATE ON kavach.alert_rule TO kavach_api_runtime;
GRANT SELECT ON kavach.alert TO kavach_api_runtime;
GRANT UPDATE (status, acknowledged_by, acknowledged_at, closed_by, closed_at) ON kavach.alert TO kavach_api_runtime;
GRANT SELECT ON kavach.alert_rule, analytics.anomaly_result, analytics.mv_weekly_node_counts, kavach.model_version, kavach.station_scope,
                analytics.area_boundary TO kavach_worker_runtime;
GRANT SELECT, INSERT ON kavach.alert TO kavach_worker_runtime;
GRANT UPDATE (status, closed_by, closed_at) ON kavach.alert TO kavach_worker_runtime;
GRANT SELECT, INSERT, UPDATE ON kavach.hierarchy_node_ref TO kavach_worker_runtime;
GRANT EXECUTE ON FUNCTION analytics.refresh_kpi_views() TO kavach_worker_runtime;
GRANT EXECUTE ON FUNCTION analytics.refresh_weekly_counts() TO kavach_analytics_runtime;
-- CAV-B09: api mode never reads raw risk scores
REVOKE ALL ON analytics.risk_score FROM kavach_api_runtime;
GRANT SELECT ON analytics.v_risk_score_usable TO kavach_api_runtime, kavach_worker_runtime;
GRANT SELECT, UPDATE (output_id) ON analytics.risk_score TO kavach_worker_runtime;
-- audit (both modes append)
GRANT SELECT, INSERT ON kavach.audit_event TO kavach_api_runtime, kavach_worker_runtime;
GRANT USAGE ON SEQUENCE kavach.audit_event_audit_id_seq TO kavach_api_runtime, kavach_worker_runtime;
