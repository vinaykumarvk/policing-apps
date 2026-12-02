#!/usr/bin/env bash
# docker-compose.test.yml kavach-db first-start init (LLD FR-007 §3.4; CAV-B05; FR-015 WP-6). THROWAWAY TEST DB ONLY.
# Runs once, as the postgres superuser, inside the container's docker-entrypoint-initdb.d phase:
#   cctns_sim: database + ltree, simulator role bootstrap (apps/cctns-simulator/scripts/bootstrap-roles.sql) — creates
#              cctns_sim_migrator, cctns_sim_api and kavach_api (IN ROLE kavach_query, kavach_scope_binder)
#   kavach:    database, the extensions schema-kavach.sql needs (superuser-only), schemas kavach + analytics, then the
#              DBA bootstrap deploy/db-roles/bootstrap.sql: kavach_migrator owns everything; logins kavach_api,
#              kavach_worker, kavach_analytics (DML-only, granted their groups by migrations-grants/grants.sql)
# Every password is the LLD test literal "test" (lld/FR-009-tests.md "Environment"); this file never runs anywhere
# but a local throwaway container.
set -euo pipefail

su_psql() { psql -v ON_ERROR_STOP=1 --username postgres "$@"; }

su_psql --dbname postgres -c "CREATE DATABASE cctns_sim" -c "CREATE DATABASE kavach"

su_psql --dbname cctns_sim -c "CREATE EXTENSION IF NOT EXISTS ltree"
su_psql --dbname cctns_sim -v db=cctns_sim -v migrator_pw=test -v app_pw=test -v query_pw=test -v eval_pw=test \
  -f /kavach-test/cctns-sim-bootstrap-roles.sql

su_psql --dbname kavach \
  -c "CREATE EXTENSION IF NOT EXISTS ltree" -c "CREATE EXTENSION IF NOT EXISTS postgis" \
  -c "CREATE EXTENSION IF NOT EXISTS vector" -c "CREATE EXTENSION IF NOT EXISTS timescaledb" \
  -c "CREATE SCHEMA IF NOT EXISTS kavach" -c "CREATE SCHEMA IF NOT EXISTS analytics"
su_psql --dbname kavach -v db=kavach -v migrator=kavach_migrator -v logins=kavach_api,kavach_worker,kavach_analytics \
  -v schemas=public,kavach,analytics -v migrator_password=test -v login_password=test \
  -f /kavach-test/bootstrap.sql
su_psql --dbname postgres -c "GRANT CONNECT ON DATABASE kavach TO kavach_api, kavach_worker, kavach_analytics"
