-- apps/kavach-api/migrations/009_station_scope.sql  (FR-009, D-9.2; idempotent)
-- Station → hierarchy path in the kavach DB (LLD FR-009 §11; DDL amendment A-1, also present in 001_kavach_schema.sql
-- since Gate C att. 3 — this file stays so a database built before the amendment converges; every statement is a no-op
-- when the table exists). Loaded by scripts/load-station-scope.ts from apps/cctns-simulator/data/ap-hierarchy.json.
CREATE TABLE IF NOT EXISTS kavach.station_scope (
  ps_cd         varchar(12)  PRIMARY KEY,
  node_path     ltree        NOT NULL,
  district_path ltree        NOT NULL,
  source        text         NOT NULL,
  loaded_at     timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT station_scope_in_district CHECK (node_path <@ district_path)
);
CREATE INDEX IF NOT EXISTS ix_station_scope_node ON kavach.station_scope USING gist (node_path);
CREATE INDEX IF NOT EXISTS ix_station_scope_district ON kavach.station_scope (district_path);
