-- case-fir runtime grants (ADR-006 D-P4-2), applied on EVERY migration run (idempotent, not recorded).
-- Deployed databases split the logins: the migrator owns schema case_fir; the runtime login is a member of the NOLOGIN
-- group role case_fir_runtime (created by the DBA, P4-06 runbook). On a fresh database where only the service's own
-- login exists (local, CI, the P4-02 oracle) the group role is absent and there is nothing to grant.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'case_fir_runtime') THEN
    GRANT USAGE ON SCHEMA case_fir TO case_fir_runtime;
    GRANT SELECT, INSERT, UPDATE ON case_fir.connector_cursor TO case_fir_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON case_fir.connector_dead_letter TO case_fir_runtime;
    GRANT SELECT, INSERT ON case_fir.event_outbox TO case_fir_runtime;
    -- the relay marks rows published / failed
    GRANT UPDATE (published_at, attempts, last_error)
      ON case_fir.event_outbox TO case_fir_runtime;
    GRANT SELECT, INSERT ON case_fir.event_consumed, case_fir.audit_event TO case_fir_runtime;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA case_fir TO case_fir_runtime;
  END IF;
END
$$;
