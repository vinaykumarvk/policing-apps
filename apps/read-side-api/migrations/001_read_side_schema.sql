-- Read side schema (ADR-006 Phase 5, D-P5-4; catalogue services read-models and search). Everything lives in schema
-- read_side and is built purely from events. G-P5-008 / OD-2: no column holds a fingerprint or a raw identifier; an
-- observation contributes only its source_ref, status and context_refs. scope_paths are the ltree paths translated
-- from the envelope scope nodes (ps:<cd> → station path, ltree kept, anything else → "ap").
CREATE SCHEMA IF NOT EXISTS read_side;

-- cctns.fir.v1 → one row per FIR; the highest record_version wins (stale or replayed FIR events never roll it back).
CREATE TABLE IF NOT EXISTS read_side.case_view (
  case_id text PRIMARY KEY,
  fir_id bigint NOT NULL UNIQUE,
  fir_reg_num text NULL,
  ps_cd text NOT NULL,
  last_change_type text NOT NULL,
  record_version integer NOT NULL CHECK (record_version >= 1),
  change_seq bigint NOT NULL,
  changed_at timestamptz NOT NULL,
  scope_paths text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- forensic.finding.v1 → findings; attached to case "fir:<fir_id>" when fir_id is present. finding_version is the
-- numeric suffix of the event key (<finding_id>:<n>); a lower one never overwrites a higher one.
CREATE TABLE IF NOT EXISTS read_side.finding_view (
  finding_id text PRIMARY KEY,
  finding_version integer NOT NULL DEFAULT 0,
  case_id text NULL,
  fir_id bigint NULL,
  forensic_case_id text NOT NULL,
  case_number text NULL,
  dopams_case_ref text NULL,
  finding_type text NOT NULL,
  severity text NOT NULL,
  state text NOT NULL,
  scope_paths text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS finding_view_case_idx ON read_side.finding_view (case_id) WHERE case_id IS NOT NULL;

-- entity.observed.v1 → the source record (service, record_id), its status and the cases it is attached to. Nothing else
-- from the observation is kept.
CREATE TABLE IF NOT EXISTS read_side.person_record (
  source_key text PRIMARY KEY,
  service text NOT NULL,
  record_id text NOT NULL,
  record_version bigint NOT NULL CHECK (record_version >= 1),
  status text NOT NULL CHECK (status IN ('active', 'withdrawn')),
  scope_paths text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (service, record_id)
);

CREATE TABLE IF NOT EXISTS read_side.person_case (
  source_key text NOT NULL REFERENCES read_side.person_record (source_key) ON DELETE CASCADE,
  case_id text NOT NULL,
  PRIMARY KEY (source_key, case_id)
);
CREATE INDEX IF NOT EXISTS person_case_case_idx ON read_side.person_case (case_id);

-- entity.resolved.v1 → entities; the highest entity_version wins. merged_into: named in another entity's
-- merged_entity_ids (its members are dropped); merged_self_version: this entity's version when that happened (0 when
-- unknown) — only a later version of its own (a revert) brings it back.
CREATE TABLE IF NOT EXISTS read_side.entity_view (
  entity_id uuid PRIMARY KEY,
  entity_version integer NOT NULL DEFAULT 0 CHECK (entity_version >= 0),
  entity_type text NOT NULL DEFAULT 'person',
  resolution_method text NULL,
  merged_into uuid NULL,
  merged_self_version integer NOT NULL DEFAULT 0,
  scope_paths text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS read_side.entity_member (
  entity_id uuid NOT NULL REFERENCES read_side.entity_view (entity_id) ON DELETE CASCADE,
  service text NOT NULL,
  record_id text NOT NULL,
  PRIMARY KEY (entity_id, service, record_id)
);
CREATE INDEX IF NOT EXISTS entity_member_source_idx ON read_side.entity_member (service, record_id);

-- entity.linked.v1 → candidate links keyed by link_id; the highest link_version wins. Open candidates of an entity =
-- its links whose status is active.
CREATE TABLE IF NOT EXISTS read_side.entity_link (
  link_id uuid PRIMARY KEY,
  link_version integer NOT NULL CHECK (link_version >= 1),
  from_entity_id uuid NOT NULL,
  to_entity_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'retracted')),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS entity_link_from_idx ON read_side.entity_link (from_entity_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS entity_link_to_idx ON read_side.entity_link (to_entity_id) WHERE status = 'active';

-- Search index (catalogue search owns search_document): kinds fir, finding, entity, built from the same events.
-- search_text = the lower-cased fields (fir_reg_num, fir_id, ps_cd / case_number, finding_type / entity_id); no names.
CREATE TABLE IF NOT EXISTS read_side.search_document (
  kind text NOT NULL CHECK (kind IN ('fir', 'finding', 'entity')),
  doc_id text NOT NULL,
  title text NOT NULL,
  case_id text NULL,
  entity_id uuid NULL,
  terms text[] NOT NULL DEFAULT '{}',
  search_text text NOT NULL,
  scope_paths text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (kind, doc_id)
);
CREATE INDEX IF NOT EXISTS search_document_terms_idx ON read_side.search_document USING gin (terms);
