-- ADR-006 D-P4-4: platform-api (identity-postings) transactional outbox. Exactly api-core outboxDdl('platform')
-- (asserted by src/__tests__/audit-event.test.ts): audit.event.v1 rows are written in the same transaction as each
-- platform.authorization_decision_evidence row and published by the in-process api-core relay. Idempotent.
CREATE SCHEMA IF NOT EXISTS platform;

CREATE TABLE IF NOT EXISTS "platform".event_outbox (
  id bigserial PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE,
  topic text NOT NULL,
  event_key text NOT NULL,
  ordering_key text NOT NULL,
  envelope jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz NULL,
  attempts int NOT NULL DEFAULT 0,
  last_error text NULL,
  UNIQUE (topic, event_key)
);
CREATE INDEX IF NOT EXISTS event_outbox_pending_idx ON "platform".event_outbox (topic, ordering_key, id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS "platform".event_consumed (
  consumer text NOT NULL,
  topic text NOT NULL,
  event_key text NOT NULL,
  event_id uuid NOT NULL,
  consumed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, topic, event_key)
);
