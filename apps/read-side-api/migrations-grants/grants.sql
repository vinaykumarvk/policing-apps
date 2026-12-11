-- read-side runtime grants (ADR-006 D-P5-4), applied on EVERY migration run (idempotent, not recorded).
-- Deployed databases split the logins: the migrator owns schema read_side; the runtime login is a member of the NOLOGIN
-- group role read_side_runtime (created by the DBA, P5-06 runbook). On a fresh database where only the service's own
-- login exists (local, CI, the P5-04 oracle) the group role is absent and there is nothing to grant.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'read_side_runtime') THEN
    GRANT USAGE ON SCHEMA read_side TO read_side_runtime;
    GRANT SELECT, INSERT, UPDATE ON read_side.case_view, read_side.finding_view, read_side.person_record,
      read_side.entity_view, read_side.entity_link TO read_side_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON read_side.person_case, read_side.entity_member, read_side.search_document
      TO read_side_runtime;
    GRANT SELECT, INSERT ON read_side.event_outbox TO read_side_runtime;
    -- the relay marks rows published / failed
    GRANT UPDATE (published_at, attempts, last_error)
      ON read_side.event_outbox TO read_side_runtime;
    GRANT SELECT, INSERT ON read_side.event_consumed TO read_side_runtime;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA read_side TO read_side_runtime;
  END IF;
END
$$;
