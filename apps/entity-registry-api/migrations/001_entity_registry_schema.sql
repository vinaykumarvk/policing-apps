-- Entity Registry schema (ADR-006 Phase 5, D-P5-3, OD-1, OD-2). Everything lives in schema entity_registry.
-- G-P5-008: no column holds a raw phone, national id, handle, name or age. Fingerprints are the 64-hex HMAC strings
-- received on entity.observed.v1, stored as they arrived; the registry never computes one.
CREATE SCHEMA IF NOT EXISTS entity_registry;

-- One row per source record (<service>:<record_id>), the latest applied observation.
CREATE TABLE IF NOT EXISTS entity_registry.observation (
  source_key text PRIMARY KEY,
  service text NOT NULL,
  record_id text NOT NULL,
  entity_type text NOT NULL,
  record_version bigint NOT NULL CHECK (record_version >= 1),
  status text NOT NULL CHECK (status IN ('active', 'withdrawn')),
  fingerprint_key_id text NOT NULL,
  phone_fps text[] NOT NULL DEFAULT '{}',
  national_id_fps text[] NOT NULL DEFAULT '{}',
  handle_fps text[] NOT NULL DEFAULT '{}',
  name_key text NULL,
  age_band smallint NULL,
  scope_nodes text[] NOT NULL DEFAULT '{}',
  scope_paths text[] NOT NULL DEFAULT '{}',
  context_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (service, record_id)
);
CREATE INDEX IF NOT EXISTS observation_phone_idx ON entity_registry.observation USING gin (phone_fps);
CREATE INDEX IF NOT EXISTS observation_national_id_idx ON entity_registry.observation USING gin (national_id_fps);
CREATE INDEX IF NOT EXISTS observation_handle_idx ON entity_registry.observation USING gin (handle_fps);
CREATE INDEX IF NOT EXISTS observation_name_key_idx ON entity_registry.observation (name_key) WHERE name_key IS NOT NULL;

-- Canonical entities. merged_into: set by an officer's accept (OD-1), cleared by revert. retired_at: the last member
-- was withdrawn.
CREATE TABLE IF NOT EXISTS entity_registry.entity (
  entity_id uuid PRIMARY KEY,
  entity_type text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  merged_into uuid NULL REFERENCES entity_registry.entity (entity_id),
  retired_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS entity_merged_into_idx ON entity_registry.entity (merged_into) WHERE merged_into IS NOT NULL;

-- Current membership: each active source record belongs to exactly one unmerged entity.
CREATE TABLE IF NOT EXISTS entity_registry.entity_member (
  source_key text PRIMARY KEY REFERENCES entity_registry.observation (source_key),
  entity_id uuid NOT NULL REFERENCES entity_registry.entity (entity_id),
  joined_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS entity_member_entity_idx ON entity_registry.entity_member (entity_id);

-- Merge candidates (OD-1: proposals only). entity_a < entity_b (uuid order). shared = the fingerprint kinds/values the
-- pair shared when proposed ("phone:<hex>", "national_id:<hex>", "handle:<hex>", "name_age:<hex>"). a_keys / b_keys
-- snapshot each side's members when the candidate closes. link_version = the entity.linked.v1 version last published.
CREATE TABLE IF NOT EXISTS entity_registry.merge_candidate (
  candidate_id uuid PRIMARY KEY,
  entity_a uuid NOT NULL REFERENCES entity_registry.entity (entity_id),
  entity_b uuid NOT NULL REFERENCES entity_registry.entity (entity_id),
  status text NOT NULL CHECK (status IN ('open', 'accepted', 'rejected', 'superseded')),
  score numeric(3, 2) NOT NULL,
  basis text[] NOT NULL,
  shared text[] NOT NULL,
  basis_refs jsonb NOT NULL,
  link_version integer NOT NULL DEFAULT 1,
  a_keys text[] NULL,
  b_keys text[] NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz NULL,
  closed_by text NULL,
  close_reason text NULL,
  CHECK (entity_a < entity_b)
);
CREATE UNIQUE INDEX IF NOT EXISTS merge_candidate_open_pair_idx ON entity_registry.merge_candidate (entity_a, entity_b) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS merge_candidate_status_idx ON entity_registry.merge_candidate (status, created_at);

-- Pairs an officer ruled out (reject, or revert of their merge) with what they shared then: the pair is proposed again
-- only when it later shares a fingerprint outside these sets.
CREATE TABLE IF NOT EXISTS entity_registry.pair_suppression (
  id bigserial PRIMARY KEY,
  entity_lo uuid NOT NULL,
  entity_hi uuid NOT NULL,
  shared text[] NOT NULL,
  cause text NOT NULL CHECK (cause IN ('rejected', 'reverted')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS pair_suppression_pair_idx ON entity_registry.pair_suppression (entity_lo, entity_hi);

-- Merge history (kept): who, when, why, which members moved, and the revert.
CREATE TABLE IF NOT EXISTS entity_registry.merge_record (
  merge_id uuid PRIMARY KEY,
  candidate_id uuid NOT NULL REFERENCES entity_registry.merge_candidate (candidate_id),
  survivor_entity_id uuid NOT NULL REFERENCES entity_registry.entity (entity_id),
  merged_entity_id uuid NOT NULL REFERENCES entity_registry.entity (entity_id),
  members_moved text[] NOT NULL,
  score numeric(3, 2) NOT NULL,
  decided_by text NOT NULL,
  reason text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reverted_at timestamptz NULL,
  reverted_by text NULL,
  revert_reason text NULL
);
CREATE INDEX IF NOT EXISTS merge_record_survivor_idx ON entity_registry.merge_record (survivor_entity_id);
CREATE INDEX IF NOT EXISTS merge_record_merged_idx ON entity_registry.merge_record (merged_entity_id);

-- Local audit trail of review decisions; each row is enqueued as one audit.event.v1 in the same transaction.
CREATE TABLE IF NOT EXISTS entity_registry.audit_event (
  audit_id bigserial PRIMARY KEY,
  actor_user_id text NOT NULL,
  action text NOT NULL,
  resource text NOT NULL,
  outcome text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
