-- FR-001: repair schema drift between DOPAMS code and migrations on a fresh database.
-- 1. custody_event: 006 created (event_type, details); 040's (action, notes, hash_before, hash_after) was skipped.
ALTER TABLE custody_event ADD COLUMN IF NOT EXISTS action      VARCHAR(50);
ALTER TABLE custody_event ADD COLUMN IF NOT EXISTS notes       TEXT;
ALTER TABLE custody_event ADD COLUMN IF NOT EXISTS hash_before VARCHAR(64);
ALTER TABLE custody_event ADD COLUMN IF NOT EXISTS hash_after  VARCHAR(64);
CREATE OR REPLACE FUNCTION custody_event_sync_columns() RETURNS trigger AS $$
BEGIN
  NEW.event_type := COALESCE(NEW.event_type, NEW.action);
  NEW.action     := COALESCE(NEW.action, NEW.event_type);
  IF NEW.event_type IS NULL THEN
    RAISE EXCEPTION 'CUSTODY_EVENT_TYPE_REQUIRED' USING ERRCODE = '23502';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_custody_event_sync_columns ON custody_event;
CREATE TRIGGER trg_custody_event_sync_columns BEFORE INSERT ON custody_event
  FOR EACH ROW EXECUTE FUNCTION custody_event_sync_columns();
-- 2. Reference-number sequences used by code but never created.
CREATE SEQUENCE IF NOT EXISTS dopams_interrogation_ref_seq;
CREATE SEQUENCE IF NOT EXISTS dopams_dossier_ref_seq;
-- 3. refresh_jurisdiction_cache(): 036 referenced parent_id; the column is parent_unit_id (002_rbac.sql).
CREATE OR REPLACE FUNCTION refresh_jurisdiction_cache() RETURNS void AS $$
BEGIN
  DELETE FROM jurisdiction_cache;
  INSERT INTO jurisdiction_cache (unit_id, ancestor_ids, descendant_ids)
  SELECT u.unit_id,
    COALESCE((WITH RECURSIVE ancestors AS (
        SELECT parent_unit_id, parent_unit_id AS ancestor_id FROM organization_unit WHERE unit_id = u.unit_id
        UNION ALL
        SELECT o.parent_unit_id, o.unit_id FROM organization_unit o JOIN ancestors a ON o.unit_id = a.parent_unit_id
        WHERE o.parent_unit_id IS NOT NULL
      ) SELECT array_agg(ancestor_id) FROM ancestors WHERE ancestor_id IS NOT NULL), '{}'::uuid[]),
    COALESCE((WITH RECURSIVE descendants AS (
        SELECT unit_id AS desc_id FROM organization_unit WHERE parent_unit_id = u.unit_id
        UNION ALL
        SELECT o.unit_id FROM organization_unit o JOIN descendants d ON o.parent_unit_id = d.desc_id
      ) SELECT array_agg(desc_id) FROM descendants), '{}'::uuid[])
  FROM organization_unit u;
  UPDATE jurisdiction_cache SET refreshed_at = NOW();
END;
$$ LANGUAGE plpgsql;
-- 4. organization_unit.code is NOT NULL UNIQUE; units created through the API get a generated code.
ALTER TABLE organization_unit ALTER COLUMN code
  SET DEFAULT ('OU-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)));
