-- ADR-006 P4-04, decision D-P4-4: kavach's transactional outbox. Every kavach.audit_event row is mirrored by one
-- audit.event.v1 platform envelope written to kavach.event_outbox in the same transaction; the api-core relay publishes
-- it (EVENT_TRANSPORT). Shape of api-core outboxDdl("kavach") (kavach.event_consumed came with migration 017).
-- Forward-only and idempotent: IF NOT EXISTS; grants guarded by the roles' existence (a fresh database where only the
-- service login exists). Both runtime groups append audit rows (and so enqueue); the api relay (api login) and any
-- relay under the worker login claim and mark rows published. migrations-grants/grants.sql re-applies the same grants.

CREATE TABLE IF NOT EXISTS kavach.event_outbox (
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
CREATE INDEX IF NOT EXISTS event_outbox_pending_idx ON kavach.event_outbox (topic, ordering_key, id) WHERE published_at IS NULL;

-- The table is granted through a regclass variable: the outbox is claimed and marked published only by the api-core
-- relay, and no SQL outside api-core spells a write statement against the outbox table by name.
DO $$ DECLARE outbox regclass := to_regclass('kavach.event_outbox'); r text; BEGIN
  FOREACH r IN ARRAY ARRAY['kavach_api_runtime', 'kavach_worker_runtime'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %s TO %I', outbox, r);
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE kavach.event_outbox_id_seq TO %I', r);
    END IF;
  END LOOP;
END $$;
