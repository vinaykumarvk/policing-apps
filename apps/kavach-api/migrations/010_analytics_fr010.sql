-- FR-010 analytics service (LLD FR-010 §3.2). Idempotent: on a database built from 001_kavach_schema.sql (byte copy of
-- data-model/schema-kavach.sql, which already carries D-5, D-11, A-6) and 002_post_signoff.sql (v_risk_score_usable)
-- every statement is a no-op; it keeps the FR-010 objects declared in their own migration as the LLD lists them.
-- Grants live in migrations-grants/grants.sql (applied on every run; CAV-B05): kavach_analytics_runtime is DML-only,
-- kavach_api_runtime reads risk scores only through analytics.v_risk_score_usable (CAV-B09).

-- D-5: accused facts per FIR version (written by the FR-009 consumer, same transaction as fir_event)
CREATE TABLE IF NOT EXISTS analytics.fir_accused_event (
  fir_id            bigint       NOT NULL,
  record_version    integer      NOT NULL,
  registered_at_utc timestamptz  NOT NULL,
  person_ref        text         NOT NULL,                 -- CCTNS person_id as text
  age_yrs           smallint,
  gender_cd         char(1)      NOT NULL CHECK (gender_cd IN ('M','F','T','U')),   -- fairness slicing only, never a feature
  co_accused_count  smallint     NOT NULL CHECK (co_accused_count >= 0),
  weapon_flag       boolean      NOT NULL,
  night_flag        boolean      NOT NULL,
  crime_head_cd     varchar(8)   NOT NULL,
  ps_cd             varchar(12)  NOT NULL,
  node_path         ltree        NOT NULL,
  PRIMARY KEY (fir_id, record_version, person_ref)         -- AM-CLOUDSQL-NOTSDB: natural key (no hypertable)
);
CREATE INDEX IF NOT EXISTS ix_fir_accused_time ON analytics.fir_accused_event (registered_at_utc DESC);
CREATE INDEX IF NOT EXISTS ix_fir_accused_person ON analytics.fir_accused_event (person_ref, registered_at_utc);
CREATE INDEX IF NOT EXISTS ix_fir_accused_path   ON analytics.fir_accused_event USING gist (node_path);
CREATE OR REPLACE VIEW analytics.fir_accused_current AS
SELECT a.* FROM analytics.fir_accused_event a
  JOIN (SELECT fir_id, max(record_version) AS v FROM analytics.fir_event GROUP BY fir_id) l
    ON l.fir_id = a.fir_id AND l.v = a.record_version;

-- D-11
ALTER TABLE analytics.hotspot_result ADD COLUMN IF NOT EXISTS params jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS ix_hotspot_lookup ON analytics.hotspot_result (area_path, method, crime_head_cd, computed_at DESC);

-- trends (STL components) for district and state nodes (amendment A-6)
CREATE TABLE IF NOT EXISTS analytics.trend_component (
  model_version_id uuid         NOT NULL REFERENCES kavach.model_version,
  node_path        ltree        NOT NULL,                  -- 'ap' or a district path
  crime_head_cd    varchar(8)   NOT NULL,                  -- top-level head
  week_start       date         NOT NULL,
  fir_count        integer      NOT NULL,
  trend            numeric(10,3),
  seasonal         numeric(10,3),
  resid            numeric(10,3),
  computed_at      timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (model_version_id, node_path, crime_head_cd, week_start)
);

-- CAV-B09: the only way risk scores are read by serving code (same definition as 002_post_signoff.sql)
CREATE OR REPLACE VIEW analytics.v_risk_score_usable AS
SELECT r.* FROM analytics.risk_score r
 WHERE r.output_id IS NOT NULL AND public.ai_output_is_usable(r.output_id);
CREATE INDEX IF NOT EXISTS ix_risk_score_output ON analytics.risk_score (output_id);
