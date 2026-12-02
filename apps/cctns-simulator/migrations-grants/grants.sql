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

