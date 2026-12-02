-- AP KAVACH data model — amendments to existing databases (all additive and idempotent)

-- ═════════════ platform DB (policing_platform), FR-008 ═════════════
CREATE EXTENSION IF NOT EXISTS ltree;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS platform.hierarchy_node (
  node_id        text        PRIMARY KEY,
  code           text        NOT NULL UNIQUE,
  level          text        NOT NULL CHECK (level IN ('STATE','RANGE','COMMISSIONERATE','DISTRICT',
                                                       'SUB_DIVISION','CIRCLE','POLICE_STATION','STATEWIDE_UNIT')),
  name_en        text        NOT NULL,
  name_te        text        NOT NULL,
  parent_id      text        REFERENCES platform.hierarchy_node (node_id),
  path           ltree       NOT NULL UNIQUE,                   -- e.g. ap.rng_guntur.dst_guntur.sdv_tenali.cir_x.ps_y
  cctns_ps_cd    text,                                          -- police-station nodes: CCTNS code
  latitude       numeric(9,6),
  longitude      numeric(9,6),
  active         boolean     NOT NULL DEFAULT true,
  CONSTRAINT hierarchy_root_or_parent CHECK ((level = 'STATE') = (parent_id IS NULL))
);
CREATE INDEX IF NOT EXISTS hierarchy_node_path_gist ON platform.hierarchy_node USING gist (path);
CREATE UNIQUE INDEX IF NOT EXISTS hierarchy_node_ps_cd ON platform.hierarchy_node (cctns_ps_cd) WHERE cctns_ps_cd IS NOT NULL;
-- path must be the parent's path plus one label (F-009)
CREATE OR REPLACE FUNCTION platform.hierarchy_node_path_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_path ltree;
BEGIN
  IF NEW.parent_id IS NULL THEN
    IF nlevel(NEW.path) <> 1 THEN RAISE EXCEPTION 'HIERARCHY_PATH_INVALID' USING ERRCODE = 'P0001'; END IF;
  ELSE
    SELECT path INTO parent_path FROM platform.hierarchy_node WHERE node_id = NEW.parent_id;
    IF parent_path IS NULL OR subpath(NEW.path, 0, nlevel(NEW.path) - 1) <> parent_path THEN
      RAISE EXCEPTION 'HIERARCHY_PATH_INVALID' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_hierarchy_node_path ON platform.hierarchy_node;
CREATE TRIGGER trg_hierarchy_node_path BEFORE INSERT OR UPDATE OF path, parent_id ON platform.hierarchy_node
  FOR EACH ROW EXECUTE FUNCTION platform.hierarchy_node_path_fn();

CREATE TABLE IF NOT EXISTS platform.user_posting (            -- AC-008-4
  posting_id           text        PRIMARY KEY,
  user_id              text        NOT NULL REFERENCES platform.platform_user (user_id) ON DELETE CASCADE,
  node_id              text        NOT NULL REFERENCES platform.hierarchy_node (node_id),
  role_template        text        NOT NULL CHECK (role_template IN ('dgp','addl_dgp','range_ig','range_dig','cp','sp','sdpo','acp','ci','sho','analyst')),
  is_additional_charge boolean     NOT NULL DEFAULT false,
  effective_from       date        NOT NULL,
  effective_to         date,
  created_by           text        NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT posting_dates_ck CHECK (effective_to IS NULL OR effective_to >= effective_from),
  -- at most one substantive (non-additional) posting at a time per user
  CONSTRAINT posting_no_overlap EXCLUDE USING gist (
    user_id WITH =,
    daterange(effective_from, COALESCE(effective_to, 'infinity'::date), '[]') WITH &&
  ) WHERE (NOT is_additional_charge)
);
CREATE INDEX IF NOT EXISTS user_posting_user_idx ON platform.user_posting (user_id);
-- platform_user.jurisdiction (JSONB, live) keeps its shape; its "scope" value set gains
-- 'circle','subdivision','range' in packages/authz (code, not a DB CHECK — none exists live).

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

-- ═════════════ dopams DB ═════════════
-- organization_unit.unit_type: strict superset of the live values {STATE,ZONE,DISTRICT,POLICE_STATION,UNIT}
ALTER TABLE organization_unit DROP CONSTRAINT IF EXISTS organization_unit_unit_type_check;
ALTER TABLE organization_unit ADD CONSTRAINT organization_unit_unit_type_check CHECK (unit_type IN
  ('STATE','ZONE','DISTRICT','POLICE_STATION','UNIT',
   'RANGE','COMMISSIONERATE','SUB_DIVISION','CIRCLE','STATEWIDE_UNIT'));
CREATE EXTENSION IF NOT EXISTS ltree;
ALTER TABLE organization_unit ADD COLUMN IF NOT EXISTS hierarchy_path ltree;  -- maps unit → platform node
CREATE INDEX IF NOT EXISTS ix_org_unit_hpath ON organization_unit USING gist (hierarchy_path);
-- Link columns to the sign-off gate: see schema-ai-signoff-links.sql (applied after schema-ai-signoff.sql).
-- CAV-C03(b): legal_mapping.mapping_source — strict superset of live {AUTO,MANUAL} adding RULE_ENGINE
-- (written by services/legal-rule-evaluator.ts:278-283; AI-originated, gated by schema-ai-signoff-links.sql).
ALTER TABLE legal_mapping DROP CONSTRAINT IF EXISTS legal_mapping_mapping_source_check;
ALTER TABLE legal_mapping ADD CONSTRAINT legal_mapping_mapping_source_check CHECK (mapping_source IN ('AUTO','MANUAL','RULE_ENGINE'));
-- CAV-C03(c): alert escalation-approval columns used by routes/escalation.routes.ts (absent live), modelled on
-- social_media migration 051_tiered_access.sql:28-36. Additive, nullable/defaulted.
ALTER TABLE alert ADD COLUMN IF NOT EXISTS escalated_from_unit_id uuid REFERENCES organization_unit (unit_id);
ALTER TABLE alert ADD COLUMN IF NOT EXISTS escalation_level integer DEFAULT 0;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS escalation_reason text;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS pending_approval boolean DEFAULT false;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS approval_requested_by uuid REFERENCES user_account (user_id);
ALTER TABLE alert ADD COLUMN IF NOT EXISTS approval_requested_at timestamptz;
ALTER TABLE alert ADD COLUMN IF NOT EXISTS approved_by uuid REFERENCES user_account (user_id);
ALTER TABLE alert ADD COLUMN IF NOT EXISTS approved_at timestamptz;

-- ═════════════ forensic DB ═════════════
CREATE EXTENSION IF NOT EXISTS ltree;
ALTER TABLE organization_unit ADD COLUMN IF NOT EXISTS hierarchy_path ltree;
CREATE INDEX IF NOT EXISTS ix_org_unit_hpath ON organization_unit USING gist (hierarchy_path);   -- FR-008 §10.1

-- ═════════════ social_media DB ═════════════
CREATE EXTENSION IF NOT EXISTS ltree;
ALTER TABLE organization_unit ADD COLUMN IF NOT EXISTS hierarchy_path ltree;
CREATE INDEX IF NOT EXISTS ix_org_unit_hpath ON organization_unit USING gist (hierarchy_path);   -- FR-008 §10.1
-- CAV-C03(b): legal_mapping.mapping_source — strict superset adding RULE_ENGINE (legal-rule-evaluator.ts:279-283).
ALTER TABLE legal_mapping DROP CONSTRAINT IF EXISTS legal_mapping_mapping_source_check;
ALTER TABLE legal_mapping ADD CONSTRAINT legal_mapping_mapping_source_check CHECK (mapping_source IN ('AUTO','MANUAL','RULE_ENGINE'));
