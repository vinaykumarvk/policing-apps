-- One-URL local stack (P2-06): one throwaway Postgres, one database per service. Run once by the postgres image's
-- init phase (docker-entrypoint-initdb.d) on an empty volume. Each service's own migrate command builds its schema.
CREATE DATABASE platform;
CREATE DATABASE dopams;
CREATE DATABASE forensic;
CREATE DATABASE social_media;
CREATE DATABASE kavach;
-- ADR-006 Phase 4 (P4-06): the Case / FIR service and the synthetic CCTNS source it polls
CREATE DATABASE case_fir;
CREATE DATABASE cctns_sim;
-- ADR-006 Phase 5 (P5-06, D-P5-6): the Person & Entity Registry and the read side (Case360, Search)
CREATE DATABASE entity_registry;
CREATE DATABASE read_side;
-- ADR-006 Phase 6 (P6-09, D-P6-9): the two external apps, each on its own database
CREATE DATABASE iqw;
CREATE DATABASE knowledge;

-- kavach: the extensions and schemas the DBA creates before the first migrate (as in
-- apps/kavach-api/src/__tests__/db-env.ts provisionEmptyKavachDb and deploy/db-roles/bootstrap.sql).
\connect kavach
CREATE EXTENSION IF NOT EXISTS ltree;
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE SCHEMA IF NOT EXISTS kavach;
CREATE SCHEMA IF NOT EXISTS analytics;
