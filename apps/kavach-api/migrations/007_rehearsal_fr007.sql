-- kavach-api migration 007 — rehearsal run header + result provenance (LLD FR-007 §2, amendment A-1; CAV-B10).
-- Idempotent. The same DDL is part of data-model/schema-kavach.sql (A-1 applied at Gate C) and therefore of 001 on a
-- fresh database; this file records it in the migration history of databases created before A-1.
-- Grants (SELECT, INSERT, UPDATE on rehearsal_run / rehearsal_result for kavach_api_runtime) are in
-- migrations-grants/grants.sql (data-model/schema-roles.sql "kavach runtime"), re-applied on every migrate run.
CREATE TABLE IF NOT EXISTS kavach.rehearsal_run (
  run_id              uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  question_set        varchar(16)  NOT NULL CHECK (question_set IN ('REHEARSAL','ALT_SCHEMA')),
  set_version         text         NOT NULL,
  set_sha256          char(64)     NOT NULL,
  dry_run_no          smallint     CHECK (dry_run_no IN (1,2)),
  install_started_at  timestamptz,
  install_finished_at timestamptz,
  bundle_commit       text         NOT NULL,
  image_digests       jsonb        NOT NULL DEFAULT '{}',
  host_profile        jsonb        NOT NULL DEFAULT '{}',
  base_url            text         NOT NULL,
  query_schema        text,
  operator            text         NOT NULL,
  started_at          timestamptz  NOT NULL DEFAULT now(),
  finished_at         timestamptz,
  items_total         integer,
  items_flow_ok       integer,
  answers_correct     integer,
  CONSTRAINT rehearsal_run_install_order CHECK (install_finished_at IS NULL OR (install_started_at IS NOT NULL AND install_finished_at >= install_started_at))
);
ALTER TABLE kavach.rehearsal_result ADD COLUMN IF NOT EXISTS answer_text text;
ALTER TABLE kavach.rehearsal_result ADD COLUMN IF NOT EXISTS detail jsonb NOT NULL DEFAULT '{}';
ALTER TABLE kavach.rehearsal_result ADD COLUMN IF NOT EXISTS presentation_scored_by text;
ALTER TABLE kavach.rehearsal_result ADD COLUMN IF NOT EXISTS presentation_scored_at timestamptz;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_rehearsal_result_run') THEN
    ALTER TABLE kavach.rehearsal_result ADD CONSTRAINT fk_rehearsal_result_run FOREIGN KEY (run_id) REFERENCES kavach.rehearsal_run (run_id);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS ix_rehearsal_run_started ON kavach.rehearsal_run (started_at DESC);
