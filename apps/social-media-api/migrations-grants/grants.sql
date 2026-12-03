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

