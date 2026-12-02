-- FR-008 §10.1 (AP KAVACH P07): hierarchy part of docs/spec/ap-kavach/data-model/schema-amendments.sql (social_media section, l.115-117).
-- The RULE_ENGINE CHECK widening after it belongs to LLD FR-012-legacy (CAV-C03b).
CREATE EXTENSION IF NOT EXISTS ltree;
ALTER TABLE organization_unit ADD COLUMN IF NOT EXISTS hierarchy_path ltree;
CREATE INDEX IF NOT EXISTS ix_org_unit_hpath ON organization_unit USING gist (hierarchy_path);   -- FR-008 §10.1
