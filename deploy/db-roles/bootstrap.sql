-- DBA bootstrap of the per-database logins and ownership (LLD FR-015 WP-6; CAV-B05; DATA_MODEL §13).
--
-- OPERATOR ACTION. Run as a superuser — or, on Google Cloud SQL, as the built-in `postgres` admin (cloudsqlsuperuser,
-- not a true superuser; the database's extensions ltree/postgis/vector created by that admin first) — once per
-- database, then re-run after any manual DDL (idempotent, all \gexec).
-- Against any shared or deployed database this transfers ownership: it is an operator/DBA step in the R2 window
-- (FR-015 O-4), never something CI or an agent runs. Passwords come from the secret store at run time as psql
-- variables; nothing in this file (or in a committed command line) holds a password.
--
--   psql "<superuser url>/dopams" -v ON_ERROR_STOP=1 \
--     -v db=dopams -v migrator=dopams_migrator -v logins=dopams_api,dopams_worker -v schemas=public \
--     -v migrator_password="$DOPAMS_MIGRATOR_PASSWORD" -v login_password="$DOPAMS_LOGIN_PASSWORD" \
--     -f deploy/db-roles/bootstrap.sql
--
--   forensic:     -v db=forensic     -v migrator=forensic_migrator -v logins=forensic_api,forensic_worker -v schemas=public
--   social_media: -v db=social_media -v migrator=sm_migrator       -v logins=sm_api,sm_worker             -v schemas=public
--   kavach:       -v db=kavach       -v migrator=kavach_migrator   -v schemas=public,kavach,analytics
--                 one run per login password: -v logins=kavach_api / kavach_worker / kavach_analytics
--
-- Logins are INHERIT so the group privileges granted by the migrations apply. The group roles
-- (ai_signoff_runtime, ai_signoff_signer [AM-012-1], <prefix>_runtime; kavach: kavach_api/worker/analytics_runtime) are PRE-CREATED here
-- (NOLOGIN, idempotent) and granted to the migrator WITH ADMIN OPTION, so the migrator (NOCREATEROLE) can run
-- FR-012 migration 003 and migrations-grants/grants.sql (amendment AM-P02-A, lld/FR-015.md WP-6). The migrations
-- keep their CREATE ROLE … IF NOT EXISTS guards. Group set derived from the migrator name (<prefix>_migrator).
-- Extension-owned objects are skipped (deptype 'e').
-- Afterwards: migrate jobs use <PREFIX>_MIGRATOR_DATABASE_URL (= migrator), services use the runtime logins.

SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT', :'migrator', :'migrator_password')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'migrator') \gexec
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT', l, :'login_password')
 FROM unnest(string_to_array(:'logins', ',')) l WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = l) \gexec
-- Cloud SQL (AM-CLOUDSQL-NOTSDB): the admin user there is NOT a superuser (cloudsqlsuperuser: CREATEROLE CREATEDB), and on
-- PostgreSQL 15 ALTER … OWNER TO needs membership of the new owner — so a non-superuser admin first joins the migrator
-- role (the documented Cloud SQL ownership-transfer pattern). A real superuser skips this (behaviour unchanged).
SELECT format('GRANT %I TO %I', :'migrator', current_user)
 WHERE NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
   AND NOT pg_has_role(current_user, :'migrator', 'MEMBER') \gexec
SELECT format('ALTER DATABASE %I OWNER TO %I', :'db', :'migrator') \gexec
SELECT format('ALTER SCHEMA %I OWNER TO %I', s, :'migrator') FROM unnest(string_to_array(:'schemas', ',')) s \gexec
SELECT format('ALTER TABLE %I.%I OWNER TO %I', schemaname, tablename, :'migrator') FROM pg_tables WHERE schemaname = ANY(string_to_array(:'schemas', ',')) \gexec
SELECT format('ALTER SEQUENCE %I.%I OWNER TO %I', schemaname, sequencename, :'migrator') FROM pg_sequences WHERE schemaname = ANY(string_to_array(:'schemas', ',')) \gexec
SELECT format('ALTER VIEW %I.%I OWNER TO %I', schemaname, viewname, :'migrator') FROM pg_views WHERE schemaname = ANY(string_to_array(:'schemas', ',')) \gexec
SELECT format('ALTER MATERIALIZED VIEW %I.%I OWNER TO %I', schemaname, matviewname, :'migrator') FROM pg_matviews WHERE schemaname = ANY(string_to_array(:'schemas', ',')) \gexec
SELECT format('ALTER ROUTINE %s OWNER TO %I', p.oid::regprocedure, :'migrator') FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = ANY(string_to_array(:'schemas', ',')) AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') \gexec
SELECT format('ALTER TYPE %I.%I OWNER TO %I', n.nspname, t.typname, :'migrator') FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
 WHERE n.nspname = ANY(string_to_array(:'schemas', ',')) AND t.typtype IN ('e','d') \gexec
-- group roles (AM-P02-A): pre-created NOLOGIN, the migrator administers them (can GRANT them to the logins)
SELECT format('CREATE ROLE %I NOLOGIN', g)
  FROM unnest(CASE replace(:'migrator', '_migrator', '')
                WHEN 'kavach' THEN ARRAY['ai_signoff_runtime','ai_signoff_signer','kavach_api_runtime','kavach_worker_runtime','kavach_analytics_runtime']
                ELSE ARRAY['ai_signoff_runtime','ai_signoff_signer', replace(:'migrator', '_migrator', '') || '_runtime'] END) g
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = g) \gexec
SELECT format('GRANT %I TO %I WITH ADMIN OPTION', g, :'migrator')
  FROM unnest(CASE replace(:'migrator', '_migrator', '')
                WHEN 'kavach' THEN ARRAY['ai_signoff_runtime','ai_signoff_signer','kavach_api_runtime','kavach_worker_runtime','kavach_analytics_runtime']
                ELSE ARRAY['ai_signoff_runtime','ai_signoff_signer', replace(:'migrator', '_migrator', '') || '_runtime'] END) g \gexec
