-- ADR-006 P4-02, decision D-P4-2: kavach consumes cctns.fir.v1 as a platform envelope through the api-core consumer
-- base, whose idempotency table is <schema>.event_consumed (shape of api-core outboxDdl, PRIMARY KEY (consumer, topic,
-- event_key)). Every key already applied through kavach.consumed_event is copied in (consumer 'kavach-fir', topic
-- cctns.fir.v1), so an event that was stored before the switch is a duplicate afterwards and no FIR is applied twice
-- (R-P4-1). The copied rows get a fresh event_id: the legacy whole-event format carried no envelope id.
--
-- kavach.consumed_event stays (read-only from now on; dropping it is later clean-up, D-P4-7).
-- Forward-only and idempotent: CREATE ... IF NOT EXISTS, the copy is ON CONFLICT DO NOTHING (a second run copies
-- nothing new), the grant is guarded by the role's existence (a fresh database where only the service login exists).

CREATE TABLE IF NOT EXISTS kavach.event_consumed (
  consumer text NOT NULL,
  topic text NOT NULL,
  event_key text NOT NULL,
  event_id uuid NOT NULL,
  consumed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, topic, event_key)
);

INSERT INTO kavach.event_consumed (consumer, topic, event_key, event_id, consumed_at)
SELECT 'kavach-fir', 'cctns.fir.v1', c.event_key, gen_random_uuid(), c.consumed_at
  FROM kavach.consumed_event c
 WHERE c.topic = 'cctns.fir.v1'
ON CONFLICT (consumer, topic, event_key) DO NOTHING;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_worker_runtime') THEN
    GRANT SELECT, INSERT ON kavach.event_consumed TO kavach_worker_runtime;
  END IF;
END $$;
