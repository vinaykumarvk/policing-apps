-- entity-registry runtime grants (ADR-006 D-P5-3), applied on EVERY migration run (idempotent, not recorded).
-- Deployed databases split the logins: the migrator owns schema entity_registry; the runtime login is a member of the
-- NOLOGIN group role entity_registry_runtime (created by the DBA, P5-06 runbook). On a fresh database where only the
-- service's own login exists (local, CI, the P5-03 oracle) the group role is absent and there is nothing to grant.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'entity_registry_runtime') THEN
    GRANT USAGE ON SCHEMA entity_registry TO entity_registry_runtime;
    GRANT SELECT, INSERT, UPDATE ON entity_registry.observation, entity_registry.entity, entity_registry.merge_candidate,
      entity_registry.merge_record TO entity_registry_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON entity_registry.entity_member TO entity_registry_runtime;
    GRANT SELECT, INSERT ON entity_registry.pair_suppression, entity_registry.audit_event TO entity_registry_runtime;
    GRANT SELECT, INSERT ON entity_registry.event_outbox TO entity_registry_runtime;
    -- the relay marks rows published / failed
    GRANT UPDATE (published_at, attempts, last_error)
      ON entity_registry.event_outbox TO entity_registry_runtime;
    GRANT SELECT, INSERT ON entity_registry.event_consumed TO entity_registry_runtime;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA entity_registry TO entity_registry_runtime;
  END IF;
END
$$;
