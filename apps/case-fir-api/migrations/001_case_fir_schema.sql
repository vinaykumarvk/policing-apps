-- case-fir schema (ADR-006 Phase 4, D-P4-2): the CCTNS change-feed cursor, its dead letters and the operator audit of
-- cursor resets. Moved from kavach (kavach.connector_cursor, public.connector_dead_letter) with the poller; the
-- production cutover seeds the cursor from kavach.connector_cursor (P4-06 runbook, R-P4-1).
CREATE SCHEMA IF NOT EXISTS case_fir;

-- durable change-feed cursor (AC-009-2): the feed's next_after; advanced in the same transaction as the outbox rows
CREATE TABLE IF NOT EXISTS case_fir.connector_cursor (
  connector     text         PRIMARY KEY,                                   -- 'cctns'
  mode          varchar(10)  NOT NULL CHECK (mode IN ('simulator','real')),
  cursor_value  text         NOT NULL CHECK (cursor_value ~ '^[0-9]+$'),
  updated_at    timestamptz  NOT NULL DEFAULT now()
);

-- failed poll cycles (D-9.6; same shape as the api-core shared connector_dead_letter)
CREATE TABLE IF NOT EXISTS case_fir.connector_dead_letter (
  id              uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id     varchar(500)  NOT NULL,
  source          varchar(100)  NOT NULL,
  connector_name  varchar(100)  NOT NULL,
  raw_data        jsonb         NOT NULL,
  error_message   text          NOT NULL,
  retry_count     integer       NOT NULL DEFAULT 0,
  failed_at       timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (external_id, source)
);
CREATE INDEX IF NOT EXISTS connector_dead_letter_connector_idx ON case_fir.connector_dead_letter (connector_name);

-- operator actions (scripts/reset-connector-cursor.ts); append-only
CREATE TABLE IF NOT EXISTS case_fir.audit_event (
  audit_id       bigserial    PRIMARY KEY,
  occurred_at    timestamptz  NOT NULL DEFAULT now(),
  actor_user_id  text         NOT NULL,
  action         text         NOT NULL,
  resource       text         NOT NULL,
  outcome        text         NOT NULL CHECK (outcome IN ('ALLOWED','DENIED','FAILED')),
  detail         jsonb        NOT NULL DEFAULT '{}'::jsonb
);
