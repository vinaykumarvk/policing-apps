-- cctns_sim role bootstrap — LOCAL / TEST ONLY (LLD FR-002 §3.5). Run by the postgres superuser against the
-- cctns_sim database (an empty, throwaway one) BEFORE `npm --workspace apps/cctns-simulator run migrate`.
-- Deployed databases are bootstrapped by the DBA (deploy/db-roles/bootstrap.sql, FR-015 WP-6); never run this there.
--
--   psql "<superuser url>/cctns_sim" -v ON_ERROR_STOP=1 -v db=cctns_sim \
--     -v migrator_pw=... -v app_pw=... -v query_pw=... -v eval_pw=... -f bootstrap-roles.sql
--
-- Passwords arrive only as psql variables (generated per run by the test harness); nothing here holds a secret.
--
-- Differences from the LLD sketch, both needed because the migrator is NOCREATEROLE / not a superuser
-- (P02 finding: deploy/db-roles/bootstrap.sql does not pre-create the cctns_sim group roles):
--  1. The NOLOGIN group roles of schema-cctns-sim.sql (cctns_writer, kavach_query, kavach_scope_binder,
--     kavach_eval) are pre-created here and granted to the migrator WITH ADMIN OPTION (the AM-P02-A pattern), so
--     001's `CREATE ROLE … IF NOT EXISTS` guards skip and migrations-grants/grants.sql can GRANT them to the logins.
--  2. 001's statements on pg_catalog objects (set_config EXECUTE, pg_settings UPDATE) need the object owner; a
--     non-superuser migrator only gets a WARNING. They are applied here as the superuser so the escape-hatch
--     revokes of DATA_MODEL §3 hold in the test database exactly as in verify.sh.

\if :{?db}
\else
  \set db cctns_sim
\endif

SELECT format('CREATE ROLE cctns_sim_migrator LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT', :'migrator_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cctns_sim_migrator') \gexec
SELECT format('ALTER ROLE cctns_sim_migrator PASSWORD %L', :'migrator_pw') \gexec
SELECT format('GRANT CREATE, CONNECT, TEMPORARY ON DATABASE %I TO cctns_sim_migrator', :'db') \gexec
SELECT format('ALTER DATABASE %I OWNER TO cctns_sim_migrator', :'db') \gexec
ALTER SCHEMA public OWNER TO cctns_sim_migrator;

-- group roles (NOLOGIN), administered by the migrator
SELECT format('CREATE ROLE %I NOLOGIN', g) FROM unnest(ARRAY['cctns_writer','kavach_query','kavach_scope_binder','kavach_eval']) g
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = g) \gexec
GRANT cctns_writer, kavach_query, kavach_scope_binder, kavach_eval TO cctns_sim_migrator WITH ADMIN OPTION;

-- runtime logins (FR-002 §3.5): cctns_sim_api = CCTNS_SIM_DATABASE_URL, kavach_api = CCTNS_QUERY_DATABASE_URL,
-- kavach_analytics = CCTNS_TRUTH_DATABASE_URL. INHERIT so group privileges apply; never owners.
SELECT format('CREATE ROLE cctns_sim_api LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT IN ROLE cctns_writer', :'app_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cctns_sim_api') \gexec
SELECT format('CREATE ROLE kavach_api LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT IN ROLE kavach_query, kavach_scope_binder', :'query_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_api') \gexec
SELECT format('CREATE ROLE kavach_analytics LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT IN ROLE kavach_eval', :'eval_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_analytics') \gexec
SELECT format('ALTER ROLE cctns_sim_api PASSWORD %L', :'app_pw') \gexec
SELECT format('ALTER ROLE kavach_api PASSWORD %L', :'query_pw') \gexec
SELECT format('ALTER ROLE kavach_analytics PASSWORD %L', :'eval_pw') \gexec

-- pg_catalog escape hatches (schema-cctns-sim.sql "Close the setting/role escape hatches"), as the object owner
REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) TO cctns_writer, cctns_sim_migrator;
REVOKE UPDATE ON pg_catalog.pg_settings FROM PUBLIC;
