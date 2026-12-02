-- FR-008 §10.1 (AP KAVACH P07): hierarchy part of docs/spec/ap-kavach/data-model/schema-amendments.sql (dopams section, l.85-92).
-- The CAV-C03 items that follow it in that section belong to LLD FR-012-legacy, not this migration.
-- organization_unit.unit_type: strict superset of the live values {STATE,ZONE,DISTRICT,POLICE_STATION,UNIT}
ALTER TABLE organization_unit DROP CONSTRAINT IF EXISTS organization_unit_unit_type_check;
ALTER TABLE organization_unit ADD CONSTRAINT organization_unit_unit_type_check CHECK (unit_type IN
  ('STATE','ZONE','DISTRICT','POLICE_STATION','UNIT',
   'RANGE','COMMISSIONERATE','SUB_DIVISION','CIRCLE','STATEWIDE_UNIT'));
CREATE EXTENSION IF NOT EXISTS ltree;
ALTER TABLE organization_unit ADD COLUMN IF NOT EXISTS hierarchy_path ltree;  -- maps unit → platform node
CREATE INDEX IF NOT EXISTS ix_org_unit_hpath ON organization_unit USING gist (hierarchy_path);
