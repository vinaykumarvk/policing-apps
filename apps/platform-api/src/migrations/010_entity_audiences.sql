-- ADR-006 Phase 5, P5-01 (D-P5-1): platform_app_role accepts the audiences entity-registry and read-models (services.json
-- ids; read-models is the audience of apps/read-side-api). Their role keys are fixed: entity-registry viewer | reviewer,
-- read-models viewer. The six domain audiences keep free-form role keys. Idempotent (drop-if-exists, then add).
-- The bootstrap platform admin's grants are a bootstrap step (seed/admin-bootstrap.ts ensureAdminEntityRoles): on a
-- fresh database that user is created only after the migrations.
ALTER TABLE platform.platform_app_role DROP CONSTRAINT IF EXISTS platform_app_role_audience_ck;
ALTER TABLE platform.platform_app_role
  ADD CONSTRAINT platform_app_role_audience_ck
  CHECK (audience IN ('dopams', 'forensic', 'social-media', 'kavach', 'iqw', 'knowledge', 'entity-registry', 'read-models'));

ALTER TABLE platform.platform_app_role DROP CONSTRAINT IF EXISTS platform_app_role_entity_roles_ck;
ALTER TABLE platform.platform_app_role
  ADD CONSTRAINT platform_app_role_entity_roles_ck
  CHECK (
    (audience <> 'entity-registry' OR role_key IN ('viewer', 'reviewer'))
    AND (audience <> 'read-models' OR role_key = 'viewer')
  );
