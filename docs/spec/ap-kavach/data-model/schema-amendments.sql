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

CREATE TABLE IF NOT EXISTS platform.user_posting (            -- AC-008-4
  posting_id           text        PRIMARY KEY,
  user_id              text        NOT NULL REFERENCES platform.platform_user (user_id) ON DELETE CASCADE,
  node_id              text        NOT NULL REFERENCES platform.hierarchy_node (node_id),
  role_template        text        NOT NULL,                    -- dgp, addl_dgp, range_ig, cp, sp, sdpo, acp, ci, sho, analyst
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

-- ═════════════ dopams DB ═════════════
-- organization_unit.unit_type: strict superset of the live values {STATE,ZONE,DISTRICT,POLICE_STATION,UNIT}
ALTER TABLE organization_unit DROP CONSTRAINT IF EXISTS organization_unit_unit_type_check;
ALTER TABLE organization_unit ADD CONSTRAINT organization_unit_unit_type_check CHECK (unit_type IN
  ('STATE','ZONE','DISTRICT','POLICE_STATION','UNIT',
   'RANGE','COMMISSIONERATE','SUB_DIVISION','CIRCLE','STATEWIDE_UNIT'));
CREATE EXTENSION IF NOT EXISTS ltree;
ALTER TABLE organization_unit ADD COLUMN IF NOT EXISTS hierarchy_path ltree;  -- maps unit → platform node
CREATE INDEX IF NOT EXISTS ix_org_unit_hpath ON organization_unit USING gist (hierarchy_path);
-- Existing approval flows record into the gate (AC-012-6):
ALTER TABLE escalation_request ADD COLUMN IF NOT EXISTS ai_output_id uuid;   -- FK added after ai_output exists
ALTER TABLE legal_mapping      ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE classification_result ADD COLUMN IF NOT EXISTS ai_output_id uuid;

-- ═════════════ forensic DB ═════════════
CREATE EXTENSION IF NOT EXISTS ltree;
ALTER TABLE organization_unit ADD COLUMN IF NOT EXISTS hierarchy_path ltree;
ALTER TABLE legal_mapping     ADD COLUMN IF NOT EXISTS ai_output_id uuid;

-- ═════════════ social_media DB ═════════════
CREATE EXTENSION IF NOT EXISTS ltree;
ALTER TABLE organization_unit ADD COLUMN IF NOT EXISTS hierarchy_path ltree;
ALTER TABLE legal_mapping     ADD COLUMN IF NOT EXISTS ai_output_id uuid;
