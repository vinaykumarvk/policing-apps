-- FR-008 §3.2 (platform-api migration 006, CAV-B10): a node's level must fit its parent's level.
CREATE OR REPLACE FUNCTION platform.hierarchy_node_parent_level_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_level text;
BEGIN
  IF NEW.parent_id IS NULL THEN RETURN NEW; END IF;           -- STATE root: hierarchy_root_or_parent covers it
  SELECT level INTO parent_level FROM platform.hierarchy_node WHERE node_id = NEW.parent_id;
  IF NOT (
       (NEW.level IN ('RANGE','COMMISSIONERATE','STATEWIDE_UNIT') AND parent_level = 'STATE')
    OR (NEW.level = 'DISTRICT'       AND parent_level IN ('RANGE','COMMISSIONERATE'))
    OR (NEW.level = 'SUB_DIVISION'   AND parent_level = 'DISTRICT')
    OR (NEW.level = 'CIRCLE'         AND parent_level = 'SUB_DIVISION')
    OR (NEW.level = 'POLICE_STATION' AND parent_level = 'CIRCLE')
  ) THEN
    RAISE EXCEPTION 'HIERARCHY_PATH_INVALID' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_hierarchy_node_parent_level ON platform.hierarchy_node;
CREATE TRIGGER trg_hierarchy_node_parent_level BEFORE INSERT OR UPDATE OF level, parent_id ON platform.hierarchy_node
  FOR EACH ROW EXECUTE FUNCTION platform.hierarchy_node_parent_level_fn();
