-- AP KAVACH data model — database `kavach` (kavach-api + services/analytics)
-- Extensions: timescaledb (Apache-2 edition only — no TSL features, AIC-001), postgis (GPL, runs as
-- part of the DB server process), vector (pgvector, PostgreSQL licence), ltree (contrib).

CREATE EXTENSION IF NOT EXISTS ltree;
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE SCHEMA IF NOT EXISTS kavach;
CREATE SCHEMA IF NOT EXISTS analytics;

-- ═════════════ Query service (FR-004 … FR-007) ═════════════
CREATE TABLE IF NOT EXISTS kavach.query_log (               -- AC-004-5
  query_id        uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         text         NOT NULL,
  scope_paths     ltree[]      NOT NULL,
  question        text         NOT NULL,
  language        varchar(2)   NOT NULL CHECK (language IN ('en','te')),
  route           varchar(4)   NOT NULL CHECK (route IN ('SQL','DOCS','BOTH')),   -- AC-005-1
  route_reason    text,
  sql_text        text,
  row_count       integer,
  rows_sample     jsonb,                                        -- ≤ 200 rows (AC-004-1)
  answer          text,
  rationale       text,
  citations       jsonb        NOT NULL DEFAULT '[]',
  trace           jsonb        NOT NULL DEFAULT '[]',           -- AC-005-3
  outcome         varchar(16)  NOT NULL CHECK (outcome IN ('ANSWERED','QUERY_REJECTED','LLM_UNAVAILABLE','ERROR')),
  reject_reason   text,
  prompt_version  text         NOT NULL,
  model           text         NOT NULL,
  latency_ms      integer      NOT NULL,
  created_at      timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_query_log_user_time ON kavach.query_log (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS kavach.image_upload (             -- FR-006
  image_id        uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         text         NOT NULL,
  sha256          char(64)     NOT NULL,
  mime_type       varchar(16)  NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp')),
  size_bytes      integer      NOT NULL CHECK (size_bytes <= 10485760),
  storage_key     text         NOT NULL,                        -- object storage (MinIO) key
  provenance_note text,                                         -- optional under IMAGE_POLICY=testing (AC-006-4)
  image_policy    varchar(10)  NOT NULL CHECK (image_policy IN ('testing','restricted')),
  question        text,
  vision_route    text,
  vision_model    text,
  result          jsonb,                                        -- description, objects, text, plates
  created_at      timestamptz  NOT NULL DEFAULT now()
);

-- Document retrieval for hybrid answers (CAV-004 decided: embedded store, see DATA_MODEL.md §4)
CREATE TABLE IF NOT EXISTS kavach.document (
  document_id     uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  title           text         NOT NULL,
  doc_type        varchar(16)  NOT NULL CHECK (doc_type IN ('SOP','POLICE_MANUAL','ACT','JUDGMENT','CIRCULAR','OTHER')),
  language        varchar(2)   NOT NULL CHECK (language IN ('en','te')),
  source_url      text,
  licence         text         NOT NULL,                        -- public documents only
  sha256          char(64)     NOT NULL UNIQUE,
  page_count      integer,
  ingested_at     timestamptz  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS kavach.document_chunk (
  chunk_id        uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id     uuid         NOT NULL REFERENCES kavach.document ON DELETE CASCADE,
  page_no         integer,
  chunk_no        integer      NOT NULL,
  content         text         NOT NULL,
  content_tsv     tsvector     GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  embedding       vector(1536) NOT NULL,                        -- dimension of the configured embedding route
  embedding_model text         NOT NULL,
  UNIQUE (document_id, chunk_no)
);
CREATE INDEX IF NOT EXISTS ix_chunk_embedding ON kavach.document_chunk USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS ix_chunk_tsv ON kavach.document_chunk USING gin (content_tsv);

CREATE TABLE IF NOT EXISTS kavach.eval_question (            -- AC-004-4, AC-004-7, AC-005-4, AC-007-3
  question_id     uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  question_set    varchar(16)  NOT NULL CHECK (question_set IN ('TUNING','SEALED','REHEARSAL','MIXED','SCOPE_ESCAPE','ALT_SCHEMA')),
  language        varchar(2)   NOT NULL CHECK (language IN ('en','te')),
  question        text         NOT NULL,
  expected_sql    text,
  expected_result jsonb,                                        -- execution-accuracy oracle
  expects_docs    boolean      NOT NULL DEFAULT false,
  scope_paths     ltree[]      NOT NULL DEFAULT '{}',
  created_at      timestamptz  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS kavach.rehearsal_result (          -- AC-007-3, AC-007-4
  run_id          uuid         NOT NULL,
  question_id     uuid         NOT NULL REFERENCES kavach.eval_question,
  query_id        uuid         REFERENCES kavach.query_log,
  score_answer    smallint     NOT NULL CHECK (score_answer IN (0,3)),
  score_justification smallint NOT NULL CHECK (score_justification IN (0,1)),
  score_presentation  smallint NOT NULL CHECK (score_presentation IN (0,1)),
  scored_by       text         NOT NULL,
  scored_at       timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, question_id)
);

-- ═════════════ Integration hub (FR-009) ═════════════
CREATE TABLE IF NOT EXISTS kavach.connector_cursor (          -- durable cursor, AC-009-2
  connector       text         PRIMARY KEY,                     -- e.g. 'cctns'
  mode            varchar(10)  NOT NULL CHECK (mode IN ('simulator','real')),
  cursor_value    text         NOT NULL,
  updated_at      timestamptz  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS kavach.consumed_event (            -- idempotent consume, AC-009-5
  event_key       text         PRIMARY KEY,                     -- '<fir_id>:<record_version>'
  topic           text         NOT NULL,
  consumed_at     timestamptz  NOT NULL DEFAULT now()
);

-- ═════════════ Analytics store (FR-009 … FR-011, FR-013, FR-014) ═════════════
CREATE TABLE IF NOT EXISTS analytics.fir_event (
  fir_id            bigint       NOT NULL,
  record_version    integer      NOT NULL,
  registered_at_utc timestamptz  NOT NULL,
  occurred_at_utc   timestamptz,
  ps_cd             varchar(12)  NOT NULL,
  node_path         ltree        NOT NULL,                      -- station's hierarchy path
  crime_head_cd     varchar(8)   NOT NULL,
  geom              geometry(Point, 4326),
  geo_precision     varchar(10)  NOT NULL CHECK (geo_precision IN ('OCCURRENCE','STATION','NONE')),
  enriched_at       timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (fir_id, record_version, registered_at_utc)
);
SELECT create_hypertable('analytics.fir_event', 'registered_at_utc', if_not_exists => TRUE);
CREATE INDEX IF NOT EXISTS ix_fir_event_geom ON analytics.fir_event USING gist (geom);
CREATE INDEX IF NOT EXISTS ix_fir_event_path ON analytics.fir_event USING gist (node_path);
CREATE INDEX IF NOT EXISTS ix_fir_event_head_time ON analytics.fir_event (crime_head_cd, registered_at_utc DESC);

-- Latest version per FIR (updates supersede earlier versions)
CREATE OR REPLACE VIEW analytics.fir_current AS
SELECT DISTINCT ON (fir_id) * FROM analytics.fir_event ORDER BY fir_id, record_version DESC;

-- Dashboard aggregate: plain materialized view refreshed on a schedule (no TSL continuous aggregates)
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_weekly_counts AS
SELECT time_bucket('7 days', registered_at_utc) AS week_start,
       subpath(node_path, 0, LEAST(3, nlevel(node_path))) AS district_path,
       crime_head_cd,
       count(*) AS fir_count
  FROM analytics.fir_current
 GROUP BY 1, 2, 3
WITH NO DATA;
CREATE UNIQUE INDEX IF NOT EXISTS ux_mv_weekly ON analytics.mv_weekly_counts (week_start, district_path, crime_head_cd);

CREATE TABLE IF NOT EXISTS analytics.area_boundary (          -- CAV-006, see DATA_MODEL.md §4
  node_path       ltree        PRIMARY KEY,
  level           varchar(16)  NOT NULL,
  name_en         text         NOT NULL,
  name_te         text         NOT NULL,
  geom            geometry(MultiPolygon, 4326) NOT NULL,
  source          text         NOT NULL,
  licence         text         NOT NULL,
  is_synthetic    boolean      NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_area_geom ON analytics.area_boundary USING gist (geom);

CREATE TABLE IF NOT EXISTS analytics.hotspot_result (
  result_id       uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  model_version_id uuid        NOT NULL,
  method          varchar(8)   NOT NULL CHECK (method IN ('DBSCAN','KMEANS','KDE')),
  area_path       ltree        NOT NULL,
  window_from     timestamptz  NOT NULL,
  window_to       timestamptz  NOT NULL,
  crime_head_cd   varchar(8),
  cluster_no      integer      NOT NULL,
  geom            geometry(Geometry, 4326) NOT NULL,
  fir_count       integer      NOT NULL,
  computed_at     timestamptz  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS analytics.forecast_result (
  model_version_id uuid        NOT NULL,
  district_path   ltree        NOT NULL,
  crime_head_cd   varchar(8)   NOT NULL,
  week_start      date         NOT NULL,
  predicted       numeric(10,2) NOT NULL,
  lower_80        numeric(10,2) NOT NULL,
  upper_80        numeric(10,2) NOT NULL,
  computed_at     timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (model_version_id, district_path, crime_head_cd, week_start)
);
CREATE TABLE IF NOT EXISTS analytics.anomaly_result (
  model_version_id uuid        NOT NULL,
  ps_cd           varchar(12)  NOT NULL,
  crime_head_cd   varchar(8)   NOT NULL,
  week_start      date         NOT NULL,
  score           numeric(8,5) NOT NULL,
  is_anomaly      boolean      NOT NULL,
  computed_at     timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (model_version_id, ps_cd, crime_head_cd, week_start)
);
CREATE TABLE IF NOT EXISTS analytics.risk_score (             -- person-level; adverse-action-capable → ai_output
  model_version_id uuid        NOT NULL,
  person_ref      text         NOT NULL,                        -- CCTNS person_id as text
  node_path       ltree        NOT NULL,
  score           numeric(6,5) NOT NULL,
  contributions   jsonb        NOT NULL,                        -- per-feature explanation (AC-010-4)
  output_id       uuid,                                         -- kavach.ai_output once raised
  computed_at     timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (model_version_id, person_ref)
);

-- ═════════════ Model registry + evaluation (FR-010, FR-013) ═════════════
CREATE TABLE IF NOT EXISTS kavach.model_version (
  model_version_id uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  model_name      text         NOT NULL,                        -- hotspot_dbscan, forecast_sarima, anomaly_iforest, risk_rf, text_to_sql route …
  version         text         NOT NULL,
  model_type      varchar(16)  NOT NULL CHECK (model_type IN ('CLASSIFIER','CLUSTERING','FORECAST','ANOMALY','LLM_ROUTE')),
  status          varchar(10)  NOT NULL DEFAULT 'CANDIDATE' CHECK (status IN ('CANDIDATE','APPROVED','REJECTED','RETIRED')),
  training_data_sha256 char(64),
  params          jsonb        NOT NULL DEFAULT '{}',
  artifact_uri    text,
  created_at      timestamptz  NOT NULL DEFAULT now(),
  UNIQUE (model_name, version)
);
CREATE TABLE IF NOT EXISTS kavach.evaluation_set (            -- AC-013-1
  eval_set_id     uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text         NOT NULL,
  version         text         NOT NULL,
  sha256          char(64)     NOT NULL,
  provenance      varchar(10)  NOT NULL DEFAULT 'synthetic' CHECK (provenance IN ('synthetic','public')),
  generator_run_id uuid,                                        -- cctns_truth.generator_run (other DB)
  split_rule      text         NOT NULL,                        -- time-ordered split description (AC-013-4)
  UNIQUE (name, version)
);
CREATE TABLE IF NOT EXISTS kavach.evaluation_run (
  eval_run_id     uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  model_version_id uuid        NOT NULL REFERENCES kavach.model_version,
  eval_set_id     uuid         NOT NULL REFERENCES kavach.evaluation_set,
  dataset_provenance varchar(10) NOT NULL CHECK (dataset_provenance IN ('synthetic','public')),
  status          varchar(10)  NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING','COMPLETED','FAILED','ABORTED')),
  passed          boolean,                                      -- NULL unless status = COMPLETED
  uat_report_uri  text,
  triggered_by    text         NOT NULL,                        -- user id or 'ci'
  started_at      timestamptz  NOT NULL DEFAULT now(),
  finished_at     timestamptz
);
CREATE TABLE IF NOT EXISTS kavach.evaluation_metric (
  eval_run_id     uuid         NOT NULL REFERENCES kavach.evaluation_run ON DELETE CASCADE,
  metric          varchar(24)  NOT NULL CHECK (metric IN ('PRECISION','RECALL','AUC','FPR','PRECISION_TOP_DECILE','PAI','MASE','EXECUTION_ACCURACY','MIXED_BOTH_CITED')),
  series_key      varchar(96)  NOT NULL DEFAULT 'ALL',          -- 'ALL' = aggregate; per-series rows e.g. '<crime_head>|<district_code>' (Gate C att. 2 F-007)
  value           numeric(8,5) NOT NULL,
  baseline_value  numeric(8,5),                                 -- AC-013-5
  threshold       numeric(8,5),
  PRIMARY KEY (eval_run_id, metric, series_key)
);

CREATE TABLE IF NOT EXISTS kavach.fairness_metric (           -- BR-G7 disparity report
  eval_run_id     uuid         NOT NULL REFERENCES kavach.evaluation_run ON DELETE CASCADE,
  group_dimension varchar(16)  NOT NULL CHECK (group_dimension IN ('DISTRICT','GENDER')),
  group_value     text         NOT NULL,
  metric          varchar(24)  NOT NULL CHECK (metric IN ('PRECISION','RECALL','FPR','SELECTION_RATE')),
  value           numeric(8,5) NOT NULL,
  support         integer      NOT NULL,
  PRIMARY KEY (eval_run_id, group_dimension, group_value, metric)
);

-- ═════════════ Alerts (FR-011) ═════════════
CREATE TABLE IF NOT EXISTS kavach.alert_rule (
  rule_id         uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text         NOT NULL,
  owner_user_id   text         NOT NULL,
  node_path       ltree        NOT NULL,                        -- must be within owner's scope (AC-011-2)
  area_path       ltree,                                        -- defaults to node_path
  area_geom       geometry(MultiPolygon, 4326),                 -- optional custom area inside node
  crime_heads     varchar(8)[] NOT NULL,
  window_minutes  integer      NOT NULL CHECK (window_minutes BETWEEN 15 AND 43200),
  threshold       integer      NOT NULL CHECK (threshold > 0),
  enabled         boolean      NOT NULL DEFAULT true,
  created_at      timestamptz  NOT NULL DEFAULT now(),
  updated_at      timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT alert_rule_area_within_node CHECK (area_path IS NULL OR area_path <@ node_path)
);
CREATE TABLE IF NOT EXISTS kavach.alert (
  alert_id        uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  source          varchar(10)  NOT NULL CHECK (source IN ('RULE','ANOMALY')),
  rule_id         uuid         REFERENCES kavach.alert_rule,
  node_path       ltree        NOT NULL,
  crime_head_cd   varchar(8),
  observed_count  integer,
  window_from     timestamptz,
  window_to       timestamptz,
  status          varchar(12)  NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ACKNOWLEDGED','CLOSED')),
  acknowledged_by text,
  acknowledged_at timestamptz,
  closed_by       text,                                         -- officer id or 'system' (auto-close after inactivity)
  closed_at       timestamptz,
  raised_at       timestamptz  NOT NULL DEFAULT now(),
  UNIQUE (rule_id, window_from)                                 -- one alert per rule per window
);
CREATE INDEX IF NOT EXISTS ix_alert_path ON kavach.alert USING gist (node_path);

-- ═════════════ Recommendations (FR-014) ═════════════
CREATE TABLE IF NOT EXISTS kavach.station_strength (          -- synthetic master; source per CAV-003
  ps_cd           varchar(12)  NOT NULL,
  shift           varchar(8)   NOT NULL CHECK (shift IN ('MORNING','EVENING','NIGHT')),
  beat_officers   integer      NOT NULL CHECK (beat_officers >= 0),
  vehicles        integer      NOT NULL CHECK (vehicles >= 0),
  is_synthetic    boolean      NOT NULL DEFAULT true,
  PRIMARY KEY (ps_cd, shift)
);
CREATE TABLE IF NOT EXISTS kavach.recommendation (
  recommendation_id uuid       PRIMARY KEY DEFAULT gen_random_uuid(),
  district_path   ltree        NOT NULL,
  shift_date      date         NOT NULL,
  shift           varchar(8)   NOT NULL CHECK (shift IN ('MORNING','EVENING','NIGHT')),
  model_version_id uuid        NOT NULL REFERENCES kavach.model_version,
  output_id       uuid         NOT NULL UNIQUE,                 -- one recommendation per AI output (sign-off, AC-014-2)
  expires_at      timestamptz  NOT NULL,                        -- end of shift; must equal ai_output.expires_at (AC-012-5)
  created_at      timestamptz  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS kavach.recommendation_area (
  recommendation_id uuid       NOT NULL REFERENCES kavach.recommendation ON DELETE CASCADE,
  rank_no         integer      NOT NULL,
  ps_cd           varchar(12)  NOT NULL,
  cell_geom       geometry(Polygon, 4326) NOT NULL,
  predicted_risk  numeric(6,5) NOT NULL,
  beat_officers   integer      NOT NULL,                        -- AC-014-3
  vehicles        integer      NOT NULL,
  reasons         jsonb        NOT NULL,
  PRIMARY KEY (recommendation_id, rank_no)
);
CREATE TABLE IF NOT EXISTS kavach.recommendation_issue (      -- issue-to-station needs a signed output
  recommendation_id uuid       PRIMARY KEY REFERENCES kavach.recommendation,
  output_id       uuid         NOT NULL,                        -- must equal recommendation.output_id (guard in post-signoff)
  signoff_id      uuid         NOT NULL,                        -- composite FK (signoff_id, output_id) in schema-kavach-post-signoff.sql
  issued_by       text         NOT NULL,
  issued_at       timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_recommendation_district_shift ON kavach.recommendation (district_path, shift_date);

-- ═════════════ Audit (NFR-5) ═════════════
CREATE TABLE IF NOT EXISTS kavach.audit_event (
  audit_id        bigserial    PRIMARY KEY,
  actor_user_id   text         NOT NULL,
  action          text         NOT NULL,                        -- e.g. query.run, image.analyse, alert_rule.create, signoff.submit
  resource        text         NOT NULL,                        -- route or entity reference
  scope_paths     ltree[]      NOT NULL DEFAULT '{}',
  outcome         varchar(10)  NOT NULL CHECK (outcome IN ('ALLOWED','DENIED','ERROR')),
  request_id      text,
  detail          jsonb        NOT NULL DEFAULT '{}',
  created_at      timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_audit_actor_time ON kavach.audit_event (actor_user_id, created_at DESC);
CREATE OR REPLACE FUNCTION kavach.audit_append_only_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'AUDIT_APPEND_ONLY' USING ERRCODE = 'P0001'; END $$;
DROP TRIGGER IF EXISTS trg_audit_append_only ON kavach.audit_event;
CREATE TRIGGER trg_audit_append_only BEFORE UPDATE OR DELETE ON kavach.audit_event
  FOR EACH ROW EXECUTE FUNCTION kavach.audit_append_only_fn();
DROP TRIGGER IF EXISTS trg_audit_no_truncate ON kavach.audit_event;
CREATE TRIGGER trg_audit_no_truncate BEFORE TRUNCATE ON kavach.audit_event
  FOR EACH STATEMENT EXECUTE FUNCTION kavach.audit_append_only_fn();

-- ═════════════ Relationships to the model registry (same DB; declared after both exist) ═════════════
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_hotspot_model') THEN
    ALTER TABLE analytics.hotspot_result ADD CONSTRAINT fk_hotspot_model FOREIGN KEY (model_version_id) REFERENCES kavach.model_version;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_forecast_model') THEN
    ALTER TABLE analytics.forecast_result ADD CONSTRAINT fk_forecast_model FOREIGN KEY (model_version_id) REFERENCES kavach.model_version;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_anomaly_model') THEN
    ALTER TABLE analytics.anomaly_result ADD CONSTRAINT fk_anomaly_model FOREIGN KEY (model_version_id) REFERENCES kavach.model_version;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_risk_model') THEN
    ALTER TABLE analytics.risk_score ADD CONSTRAINT fk_risk_model FOREIGN KEY (model_version_id) REFERENCES kavach.model_version;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS ix_alert_rule_path ON kavach.alert_rule USING gist (node_path);
CREATE INDEX IF NOT EXISTS ix_risk_score_path ON analytics.risk_score USING gist (node_path);

-- ═════════════ Data-plane LLD amendments (Gate C att. 3) ═════════════
-- FR-009 D-9.2 (migration 009): station → hierarchy path in the kavach DB (the consumer's enrichment source;
-- also used for district derivation, F-018). Loaded from the hierarchy file by an idempotent script.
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

-- FR-010 D-5 (migration 010): accused facts per FIR version, written by the FR-009 consumer in the same store
-- transaction as fir_event. gender_cd is for fairness slicing only, never a model feature.
CREATE TABLE IF NOT EXISTS analytics.fir_accused_event (
  fir_id            bigint       NOT NULL,
  record_version    integer      NOT NULL,
  registered_at_utc timestamptz  NOT NULL,
  person_ref        text         NOT NULL,                 -- CCTNS person_id as text
  age_yrs           smallint,
  gender_cd         char(1)      NOT NULL CHECK (gender_cd IN ('M','F','T','U')),
  co_accused_count  smallint     NOT NULL CHECK (co_accused_count >= 0),
  weapon_flag       boolean      NOT NULL,
  night_flag        boolean      NOT NULL,
  crime_head_cd     varchar(8)   NOT NULL,
  ps_cd             varchar(12)  NOT NULL,
  node_path         ltree        NOT NULL,
  PRIMARY KEY (fir_id, record_version, person_ref, registered_at_utc)
);
SELECT create_hypertable('analytics.fir_accused_event', 'registered_at_utc', if_not_exists => TRUE);
CREATE INDEX IF NOT EXISTS ix_fir_accused_person ON analytics.fir_accused_event (person_ref, registered_at_utc);
CREATE INDEX IF NOT EXISTS ix_fir_accused_path   ON analytics.fir_accused_event USING gist (node_path);
CREATE OR REPLACE VIEW analytics.fir_accused_current AS
SELECT a.* FROM analytics.fir_accused_event a
  JOIN (SELECT fir_id, max(record_version) AS v FROM analytics.fir_event GROUP BY fir_id) l
    ON l.fir_id = a.fir_id AND l.v = a.record_version;

-- FR-010 D-11: clustering parameters actually used, per result row
ALTER TABLE analytics.hotspot_result ADD COLUMN IF NOT EXISTS params jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS ix_hotspot_lookup ON analytics.hotspot_result (area_path, method, crime_head_cd, computed_at DESC);

-- FR-010 A-6: STL trend components for the state and district nodes (lower nodes: counts with NULL components)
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

-- FR-013 D-2/D-3/D-4 (migration 013): report in the run row; one RUNNING run per (model, set); completion function
ALTER TABLE kavach.evaluation_run ADD COLUMN IF NOT EXISTS uat_report jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS ux_eval_run_running
  ON kavach.evaluation_run (model_version_id, eval_set_id) WHERE status = 'RUNNING';
CREATE INDEX IF NOT EXISTS ix_eval_run_started ON kavach.evaluation_run (started_at DESC, eval_run_id DESC);
CREATE INDEX IF NOT EXISTS ix_eval_run_model ON kavach.evaluation_run (model_version_id, started_at DESC);

-- T-ER-01 + T-MV-01..05 in one place (SM-EVALUATION-RUN, SM-MODEL-VERSION). The caller has inserted the
-- evaluation_metric / fairness_metric rows in the same transaction. NOT_FOUND / CONFLICT are internal signals.
CREATE OR REPLACE FUNCTION kavach.complete_evaluation_run(p_run uuid, p_passed boolean, p_report jsonb, p_report_uri text)
RETURNS TABLE (status_before text, status_after text, transitions text[])
LANGUAGE plpgsql AS $$
DECLARE r kavach.evaluation_run; mv kavach.model_version; t text[] := '{}'; prev uuid;
BEGIN
  SELECT * INTO r FROM kavach.evaluation_run WHERE eval_run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001'; END IF;
  IF r.status <> 'RUNNING' THEN RAISE EXCEPTION 'CONFLICT' USING ERRCODE = 'P0001'; END IF;
  IF p_passed IS NULL THEN RAISE EXCEPTION 'CONFLICT' USING ERRCODE = 'P0001'; END IF;
  PERFORM 1 FROM kavach.model_version
    WHERE model_name = (SELECT model_name FROM kavach.model_version WHERE model_version_id = r.model_version_id)
    ORDER BY model_version_id FOR UPDATE;
  SELECT * INTO mv FROM kavach.model_version WHERE model_version_id = r.model_version_id;
  UPDATE kavach.evaluation_run
     SET status = 'COMPLETED', passed = p_passed, finished_at = now(), uat_report = p_report, uat_report_uri = p_report_uri
   WHERE eval_run_id = p_run;                                                               -- T-ER-01
  IF p_passed AND mv.status = 'CANDIDATE' THEN
    UPDATE kavach.model_version SET status = 'RETIRED'
     WHERE model_name = mv.model_name AND status = 'APPROVED' AND model_version_id <> mv.model_version_id;
    IF FOUND THEN t := t || 'T-MV-03'::text; END IF;
    UPDATE kavach.model_version SET status = 'APPROVED' WHERE model_version_id = mv.model_version_id;
    t := t || 'T-MV-01'::text;
  ELSIF NOT p_passed AND mv.status = 'CANDIDATE' THEN
    UPDATE kavach.model_version SET status = 'REJECTED' WHERE model_version_id = mv.model_version_id;
    t := t || 'T-MV-02'::text;
  ELSIF NOT p_passed AND mv.status = 'APPROVED' THEN
    UPDATE kavach.model_version SET status = 'REJECTED' WHERE model_version_id = mv.model_version_id;
    t := t || 'T-MV-04'::text;
    SELECT model_version_id INTO prev FROM kavach.model_version
     WHERE model_name = mv.model_name AND status = 'RETIRED' ORDER BY created_at DESC, model_version_id DESC LIMIT 1;
    IF prev IS NOT NULL THEN
      UPDATE kavach.model_version SET status = 'APPROVED' WHERE model_version_id = prev;
      t := t || 'T-MV-05'::text;
    END IF;
  END IF;   -- passed on APPROVED: no change; RETIRED / REJECTED versions are never changed by an evaluation
  RETURN QUERY SELECT mv.status::text,
                      (SELECT m.status::text FROM kavach.model_version m WHERE m.model_version_id = mv.model_version_id), t;
END $$;
REVOKE ALL ON FUNCTION kavach.complete_evaluation_run(uuid, boolean, jsonb, text) FROM PUBLIC;
