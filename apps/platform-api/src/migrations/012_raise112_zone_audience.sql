-- RAISE-112 P02: the audience raise112 with fixed role keys, the ZONE level and the dcp posting role.
-- Zone tree: STATE > COMMISSIONERATE > ZONE > SUB_DIVISION > POLICE_STATION. The Andhra Pradesh rules of migration 006
-- are unchanged: ZONE is refused under the root 'ap', and a station may skip CIRCLE only inside a zone. Idempotent.
ALTER TABLE platform.platform_app_role DROP CONSTRAINT IF EXISTS platform_app_role_audience_ck;
ALTER TABLE platform.platform_app_role
  ADD CONSTRAINT platform_app_role_audience_ck
  CHECK (audience IN ('dopams', 'forensic', 'social-media', 'kavach', 'iqw', 'knowledge', 'entity-registry', 'read-models', 'raise112'));

ALTER TABLE platform.platform_app_role DROP CONSTRAINT IF EXISTS platform_app_role_raise112_roles_ck;
ALTER TABLE platform.platform_app_role
  ADD CONSTRAINT platform_app_role_raise112_roles_ck
  CHECK (audience <> 'raise112' OR role_key IN ('call_taker', 'dispatcher', 'first_responder', 'investigating_officer',
                                                'supervisor', 'command_centre', 'administrator'));

ALTER TABLE platform.hierarchy_node DROP CONSTRAINT IF EXISTS hierarchy_node_level_check;
ALTER TABLE platform.hierarchy_node
  ADD CONSTRAINT hierarchy_node_level_check
  CHECK (level IN ('STATE', 'RANGE', 'COMMISSIONERATE', 'ZONE', 'DISTRICT', 'SUB_DIVISION', 'CIRCLE', 'POLICE_STATION', 'STATEWIDE_UNIT'));

ALTER TABLE platform.user_posting DROP CONSTRAINT IF EXISTS user_posting_role_template_check;
ALTER TABLE platform.user_posting
  ADD CONSTRAINT user_posting_role_template_check
  CHECK (role_template IN ('dgp', 'addl_dgp', 'range_ig', 'range_dig', 'cp', 'dcp', 'sp', 'sdpo', 'acp', 'ci', 'sho', 'analyst'));

CREATE OR REPLACE FUNCTION platform.hierarchy_node_parent_level_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_level text; grandparent_level text;
BEGIN
  IF NEW.parent_id IS NULL THEN RETURN NEW; END IF;           -- STATE root: hierarchy_root_or_parent covers it
  SELECT p.level, g.level INTO parent_level, grandparent_level
    FROM platform.hierarchy_node p LEFT JOIN platform.hierarchy_node g ON g.node_id = p.parent_id
   WHERE p.node_id = NEW.parent_id;
  IF (
       (NEW.level IN ('RANGE','COMMISSIONERATE','STATEWIDE_UNIT') AND parent_level = 'STATE')
    OR (NEW.level = 'ZONE'           AND parent_level = 'COMMISSIONERATE' AND subpath(NEW.path, 0, 1) <> 'ap'::ltree)
    OR (NEW.level = 'DISTRICT'       AND parent_level IN ('RANGE','COMMISSIONERATE'))
    OR (NEW.level = 'SUB_DIVISION'   AND parent_level IN ('DISTRICT','ZONE'))
    OR (NEW.level = 'CIRCLE'         AND parent_level = 'SUB_DIVISION')
    OR (NEW.level = 'POLICE_STATION' AND parent_level = 'CIRCLE')
    OR (NEW.level = 'POLICE_STATION' AND parent_level = 'SUB_DIVISION' AND grandparent_level = 'ZONE')
  ) IS NOT TRUE THEN
    RAISE EXCEPTION 'HIERARCHY_PATH_INVALID' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
