-- AP KAVACH data model — database roles and grants (CAV-B05; LLD FR-012 §3.2/§3.3, LLD FR-015 WP-6)
-- Operator decision 2026-12-02: per service, one migrator login (owns every object, runs migrations) and separate
-- runtime logins <app>_api and <app>_worker (kavach also kavach_analytics). Runtime logins are DML-only: no
-- ownership, TRUNCATE, TRIGGER, REFERENCES or CREATE, so they cannot ALTER/DISABLE a trigger or truncate a table.
--
-- Logins (LOGIN roles with passwords) are created by the DBA bootstrap (deploy/db-roles/bootstrap.sql, FR-015);
-- this file creates the NOLOGIN group roles, grants privileges to the groups, makes existing logins members and
-- hands ownership to the migrator when that login exists. Re-runnable after every migration (idempotent).
-- Apply order: after every schema file of the database.
--   dopams, forensic, social_media: section "gate runtime" + section "domain runtime"
--   kavach:                         section "gate runtime" + section "kavach runtime"
--   cctns_sim:                      section "cctns_sim runtime"
-- Canonical login names (coordinator 2026-12-02): <app>_migrator (owner), <app>_api, <app>_worker (DML-only):
-- dopams_*, forensic_*, sm_* (social_media), kavach_* (+ kavach_analytics), cctns_sim_*. The NOLOGIN roles of
-- schema-cctns-sim.sql stay groups: cctns_writer -> cctns_sim_api/_worker; kavach_query + kavach_scope_binder ->
-- kavach_api (query service, CCTNS_QUERY_DATABASE_URL); kavach_eval -> kavach_analytics (CCTNS_TRUTH_DATABASE_URL).

-- ═════════════ gate runtime (dopams, forensic, social_media, kavach; FR-012 §3.2 packages/ai-signoff 003) ═════════════
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_signoff_runtime') THEN CREATE ROLE ai_signoff_runtime NOLOGIN; END IF;
END $$;
REVOKE ALL ON ai_output_type, ai_output_type_audit, ai_output, ai_signoff FROM PUBLIC;
GRANT SELECT ON ai_output_type TO ai_signoff_runtime;
GRANT UPDATE (informational, adverse_capable, min_rank_level) ON ai_output_type TO ai_signoff_runtime;
GRANT SELECT, INSERT ON ai_output_type_audit TO ai_signoff_runtime;           -- audit trigger runs as the caller
GRANT USAGE ON SEQUENCE ai_output_type_audit_audit_id_seq TO ai_signoff_runtime;
GRANT SELECT, INSERT ON ai_output TO ai_signoff_runtime;
GRANT UPDATE (status) ON ai_output TO ai_signoff_runtime;                     -- trg_ai_signoff_apply, expire sweep, FOR UPDATE
GRANT SELECT ON ai_signoff TO ai_signoff_runtime;
-- AMB-17 (P11 security review S1): only the API login may sign; workers raise and expire outputs but never sign.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_signoff_signer') THEN CREATE ROLE ai_signoff_signer NOLOGIN; END IF;
END $$;
GRANT SELECT, INSERT ON ai_signoff TO ai_signoff_signer;
DO $$ BEGIN
  -- legacy gate (app DBs only): trg_gate functions PERFORM ai_gate_enforce as the caller; the function itself refuses
  -- direct calls (pg_trigger_depth() = 0) and is the only writer of ai_output_use (SECURITY DEFINER, owner = migrator).
  IF to_regprocedure('ai_gate_enforce(text,text,text[],uuid,uuid,boolean,boolean,boolean,boolean,ltree[])') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION ai_gate_enforce(text,text,text[],uuid,uuid,boolean,boolean,boolean,boolean,ltree[]) TO ai_signoff_runtime';
  END IF;
  IF to_regclass('ai_output_use') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON ai_output_use FROM PUBLIC, ai_signoff_runtime';
  END IF;
END $$;
-- deliberately absent: DELETE, TRUNCATE, TRIGGER, REFERENCES on any gate table; no privilege on ai_output_use

-- ═════════════ domain runtime (dopams, forensic, social_media; FR-015 WP-6 migrations-grants/grants.sql) ═════════════
DO $$
DECLARE
  p text := CASE current_database() WHEN 'dopams' THEN 'dopams' WHEN 'forensic' THEN 'forensic' WHEN 'social_media' THEN 'sm' END;
  g text; l text; m text; r record; kind text;
BEGIN
  IF p IS NULL THEN RAISE EXCEPTION 'domain runtime section applied to unexpected database %', current_database(); END IF;
  g := p || '_runtime'; m := p || '_migrator';
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = g) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', g); END IF;
  EXECUTE 'REVOKE CREATE ON SCHEMA public FROM PUBLIC';
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', g);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', g);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', g);
  EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO %I', g);
  EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM %I', g);
  -- audit trails are append-only for the runtime
  IF to_regclass('public.audit_event') IS NOT NULL THEN EXECUTE format('REVOKE UPDATE, DELETE ON audit_event FROM %I', g); END IF;
  IF to_regclass('public.audit_log') IS NOT NULL THEN EXECUTE format('REVOKE UPDATE, DELETE ON audit_log FROM %I', g); END IF;
  -- gate tables only through the group (column-limited); never the consumption ledger
  IF to_regclass('public.ai_output') IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON ai_output_type, ai_output_type_audit, ai_output, ai_signoff FROM %I', g);
    EXECUTE format('GRANT ai_signoff_runtime TO %I', g);
  END IF;
  IF to_regclass('public.ai_output_use') IS NOT NULL THEN EXECUTE format('REVOKE ALL ON ai_output_use FROM %I', g); END IF;
  -- runtime logins (created by the DBA bootstrap) join the group
  FOREACH l IN ARRAY ARRAY[p || '_api', p || '_worker'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = l) THEN EXECUTE format('GRANT %I TO %I', g, l); END IF;
  END LOOP;
  -- only the API login signs (AMB-17)
  IF to_regclass('public.ai_signoff') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = p || '_api') THEN
    EXECUTE format('GRANT ai_signoff_signer TO %I', p || '_api');
  END IF;
  -- the migrator owns every non-extension object (sequences owned by a column follow their table)
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = m) THEN
    EXECUTE format('GRANT USAGE, CREATE ON SCHEMA public TO %I', m);
    FOR r IN SELECT n.nspname, c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S')
                AND pg_get_userbyid(c.relowner) <> m
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('e','a','i')) LOOP
      kind := CASE r.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END;
      EXECUTE format('ALTER %s %I.%I OWNER TO %I', kind, r.nspname, r.relname, m);
    END LOOP;
    FOR r IN SELECT p2.oid::regprocedure AS sig FROM pg_proc p2 JOIN pg_namespace n ON n.oid = p2.pronamespace
              WHERE n.nspname = 'public' AND pg_get_userbyid(p2.proowner) <> m
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p2.oid AND d.deptype = 'e') LOOP
      EXECUTE format('ALTER ROUTINE %s OWNER TO %I', r.sig, m);
    END LOOP;
  END IF;
END $$;

-- ═════════════ kavach runtime (kavach; FR-012 §3.3 + grant lists of LLDs FR-004…FR-014) ═════════════
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_api_runtime') THEN CREATE ROLE kavach_api_runtime NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_worker_runtime') THEN CREATE ROLE kavach_worker_runtime NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_analytics_runtime') THEN CREATE ROLE kavach_analytics_runtime NOLOGIN; END IF;
END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT ai_signoff_runtime TO kavach_api_runtime, kavach_worker_runtime;
GRANT ai_signoff_signer TO kavach_api_runtime;                                -- only the API signs (AMB-17)
GRANT SELECT ON ai_output, ai_output_type, ai_signoff TO kavach_analytics_runtime;     -- reads only; never writes the gate
GRANT USAGE ON SCHEMA public, kavach, analytics TO kavach_api_runtime, kavach_worker_runtime, kavach_analytics_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public, kavach, analytics TO kavach_api_runtime, kavach_worker_runtime, kavach_analytics_runtime;

-- FR-009 (connector / consumer: worker)
GRANT SELECT, INSERT, UPDATE ON kavach.station_scope, kavach.connector_cursor TO kavach_worker_runtime;
GRANT SELECT, INSERT ON kavach.consumed_event, analytics.fir_event, analytics.fir_accused_event TO kavach_worker_runtime;
-- ADR-006 P4-02: the envelope consumer's idempotency table (migration 017)
GRANT SELECT, INSERT ON kavach.event_consumed TO kavach_worker_runtime;
DO $$ BEGIN
  IF to_regclass('public.connector_dead_letter') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON connector_dead_letter TO kavach_worker_runtime;
  END IF;
END $$;
-- FR-010 (analytics service)
GRANT SELECT ON analytics.trend_component TO kavach_api_runtime;
GRANT SELECT ON analytics.fir_event, analytics.fir_current, analytics.fir_accused_event, analytics.fir_accused_current,
                kavach.station_scope TO kavach_analytics_runtime;
GRANT SELECT, INSERT, DELETE ON analytics.hotspot_result, analytics.forecast_result, analytics.anomaly_result, analytics.risk_score,
                analytics.trend_component TO kavach_analytics_runtime;
GRANT UPDATE (score, contributions, node_path, computed_at) ON analytics.risk_score TO kavach_analytics_runtime;   -- never output_id
GRANT SELECT, INSERT ON kavach.model_version TO kavach_analytics_runtime;                    -- AM-013-1: born CANDIDATE (trigger)
GRANT UPDATE (training_data_sha256, params, artifact_uri) ON kavach.model_version TO kavach_analytics_runtime;  -- never status
-- FR-011 (LLD FR-011 §3.2 grant block, verbatim)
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
-- CAV-B09: the api login never reads raw risk scores; only the usable view (owned by the migrator)
REVOKE ALL ON analytics.risk_score FROM kavach_api_runtime;
GRANT SELECT ON analytics.v_risk_score_usable TO kavach_api_runtime, kavach_worker_runtime;
GRANT SELECT, UPDATE (output_id) ON analytics.risk_score TO kavach_worker_runtime;
-- audit (both modes append)
GRANT SELECT, INSERT ON kavach.audit_event TO kavach_api_runtime, kavach_worker_runtime;
-- ADR-006 P4-04 (D-P4-4): audit.event.v1 outbox (migration 018) — both modes enqueue; the relay marks rows published
DO $$ DECLARE outbox regclass := to_regclass('kavach.event_outbox'); BEGIN
  IF outbox IS NOT NULL THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %s TO kavach_api_runtime, kavach_worker_runtime', outbox);
  END IF;
END $$;
-- FR-004 (query service), FR-005 (documents), FR-006 (images), FR-007 (rehearsal)
GRANT SELECT, INSERT ON kavach.query_log, kavach.document, kavach.document_chunk, kavach.image_upload TO kavach_api_runtime;
GRANT SELECT ON kavach.eval_question TO kavach_api_runtime;
GRANT SELECT, INSERT, UPDATE ON kavach.rehearsal_run, kavach.rehearsal_result TO kavach_api_runtime;
DO $$ BEGIN
  IF to_regclass('public.model_prediction_log') IS NOT NULL THEN
    GRANT SELECT, INSERT ON model_prediction_log TO kavach_api_runtime;
    GRANT SELECT ON llm_system_prompt, llm_provider_config TO kavach_api_runtime;
  END IF;
END $$;
-- FR-013 (evaluation: api = LLM-route recorder + routes, worker = watchdog, analytics = evaluation writes)
GRANT EXECUTE ON FUNCTION kavach.complete_evaluation_run(uuid, boolean, jsonb, text) TO kavach_api_runtime, kavach_analytics_runtime;
GRANT SELECT ON kavach.evaluation_set, kavach.fairness_metric TO kavach_api_runtime;
GRANT SELECT, INSERT, UPDATE ON kavach.evaluation_run TO kavach_api_runtime, kavach_analytics_runtime;
GRANT SELECT, INSERT ON kavach.evaluation_metric TO kavach_api_runtime, kavach_analytics_runtime;
GRANT SELECT, INSERT ON kavach.evaluation_set TO kavach_analytics_runtime;                   -- AM-013-1: registration, append-only (no UPDATE/DELETE)
GRANT SELECT, INSERT ON kavach.fairness_metric TO kavach_analytics_runtime;
GRANT SELECT ON kavach.evaluation_run TO kavach_worker_runtime;
GRANT UPDATE (status, finished_at) ON kavach.evaluation_run TO kavach_worker_runtime;
-- FR-014 (recommendations)
GRANT SELECT ON kavach.station_strength TO kavach_api_runtime, kavach_analytics_runtime;
GRANT SELECT, INSERT, UPDATE ON kavach.station_strength TO kavach_worker_runtime;
GRANT INSERT ON kavach.recommendation, kavach.recommendation_area, kavach.recommendation_issue TO kavach_api_runtime;
GRANT SELECT, INSERT ON kavach.recommendation, kavach.recommendation_area TO kavach_worker_runtime;   -- patrol-plan-schedule (FR-014 §5.1a); never issues
GRANT SELECT ON kavach.hierarchy_node_ref TO kavach_analytics_runtime;
-- PPB-002 (AM-PPB002): shared rate-limit counters, api login only (kavach-api migration 015; guarded so this file still
-- loads on a database built from the data-model artefacts alone, which do not carry the table). The logout deny-list
-- that 015 also created is dropped by migration 016 (ADR-006 P1-09, D-P1-6) and has no grant.
DO $$ BEGIN
  IF to_regclass('kavach.rate_limit_counter') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON kavach.rate_limit_counter TO kavach_api_runtime;
  END IF;
END $$;
-- never for runtime groups
REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public, kavach, analytics
  FROM kavach_api_runtime, kavach_worker_runtime, kavach_analytics_runtime;

-- logins join their group; the migrator owns every non-extension object in public, kavach, analytics
DO $$
DECLARE r record; kind text; m text := 'kavach_migrator';
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_api') THEN GRANT kavach_api_runtime TO kavach_api; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_worker') THEN GRANT kavach_worker_runtime TO kavach_worker; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_analytics') THEN GRANT kavach_analytics_runtime TO kavach_analytics; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = m) THEN
    EXECUTE format('GRANT USAGE, CREATE ON SCHEMA public, kavach, analytics TO %I', m);
    FOR r IN SELECT n.nspname, c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname IN ('public','kavach','analytics') AND c.relkind IN ('r','p','v','m','S')
                AND pg_get_userbyid(c.relowner) <> m
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('e','a','i')) LOOP
      kind := CASE r.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END;
      EXECUTE format('ALTER %s %I.%I OWNER TO %I', kind, r.nspname, r.relname, m);
    END LOOP;
    FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public','kavach','analytics') AND pg_get_userbyid(p.proowner) <> m
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e') LOOP
      EXECUTE format('ALTER ROUTINE %s OWNER TO %I', r.sig, m);
    END LOOP;
  END IF;
END $$;

-- ═════════════ cctns_sim runtime (cctns_sim; FR-002 §3.5, FR-003, FR-004 query service) ═════════════
DO $$
DECLARE r record; kind text; m text := 'cctns_sim_migrator'; l text;
BEGIN
  FOREACH l IN ARRAY ARRAY['cctns_sim_api','cctns_sim_worker'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = l) THEN EXECUTE format('GRANT cctns_writer TO %I', l); END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_api') THEN GRANT kavach_query, kavach_scope_binder TO kavach_api; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_analytics') THEN GRANT kavach_eval TO kavach_analytics; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = m) THEN
    EXECUTE format('GRANT USAGE, CREATE ON SCHEMA cctns, cctns_truth, cctns_outbox, cctns_scope, cctns_api TO %I', m);
    FOR r IN SELECT n.nspname, c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname IN ('cctns','cctns_truth','cctns_outbox','cctns_scope','cctns_api') AND c.relkind IN ('r','p','v','m','S')
                AND pg_get_userbyid(c.relowner) <> m
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('e','a','i')) LOOP
      kind := CASE r.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END;
      EXECUTE format('ALTER %s %I.%I OWNER TO %I', kind, r.nspname, r.relname, m);
    END LOOP;
    FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('cctns','cctns_truth','cctns_outbox','cctns_scope','cctns_api') AND pg_get_userbyid(p.proowner) <> m
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e') LOOP
      EXECUTE format('ALTER ROUTINE %s OWNER TO %I', r.sig, m);
    END LOOP;
  END IF;
END $$;

