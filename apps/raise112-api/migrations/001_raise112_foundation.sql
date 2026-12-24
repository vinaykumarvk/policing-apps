-- RAISE-112 P02: incidents with their versions and assignments, and a tamper-evident audit trail.
CREATE SCHEMA IF NOT EXISTS raise112;

-- Latest state of each incident. source_version orders the updates sent by the 112 system.
CREATE TABLE raise112.incident (
  incident_id uuid PRIMARY KEY,
  source text NOT NULL,
  source_ref text NOT NULL,
  source_version bigint NOT NULL CHECK (source_version >= 1),
  area_path text NOT NULL CHECK (area_path ~ '^[a-z0-9_]+(\.[a-z0-9_]+)*$'),
  received_at timestamptz NOT NULL,
  is_demo boolean NOT NULL DEFAULT true,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (source, source_ref)
);
CREATE INDEX incident_received_idx ON raise112.incident (received_at DESC, incident_id);
CREATE INDEX incident_area_idx ON raise112.incident (area_path text_pattern_ops);

CREATE TABLE raise112.incident_version (
  incident_id uuid NOT NULL REFERENCES raise112.incident (incident_id) ON DELETE CASCADE,
  source_version bigint NOT NULL,
  data jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (incident_id, source_version)
);

-- Who works on an incident: first responders and investigating officers see only their own.
CREATE TABLE raise112.incident_assignment (
  incident_id uuid NOT NULL REFERENCES raise112.incident (incident_id) ON DELETE CASCADE,
  user_id text NOT NULL,
  role_key text NOT NULL CHECK (role_key IN ('first_responder', 'investigating_officer')),
  assigned_by text NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (incident_id, user_id, role_key)
);
CREATE INDEX incident_assignment_user_idx ON raise112.incident_assignment (user_id, role_key);

-- Audit: position n carries the hash of position n-1. Never put names, numbers or call text in detail.
CREATE TABLE raise112.audit_event (
  position bigint PRIMARY KEY,
  at timestamptz NOT NULL,
  actor_id text NOT NULL,
  actor_roles text[] NOT NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NULL,
  outcome text NOT NULL CHECK (outcome IN ('ALLOWED', 'DENIED')),
  purpose text NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  prev_hash text NOT NULL,
  hash text NOT NULL UNIQUE
);
CREATE INDEX audit_event_entity_idx ON raise112.audit_event (entity_type, entity_id, position);

CREATE FUNCTION raise112.audit_hash(e raise112.audit_event) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(
    e.position, to_char(e.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), e.actor_id, to_jsonb(e.actor_roles), e.action,
    e.entity_type, e.entity_id, e.outcome, e.purpose, e.detail, e.prev_hash)::text, 'UTF8')), 'hex')
$$;

CREATE FUNCTION raise112.audit_chain_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE last raise112.audit_event;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('raise112.audit_event'));   -- one writer at a time, so the chain cannot fork
  SELECT * INTO last FROM raise112.audit_event ORDER BY position DESC LIMIT 1;
  NEW.position := COALESCE(last.position, 0) + 1;
  NEW.prev_hash := COALESCE(last.hash, 'GENESIS');
  NEW.at := clock_timestamp();
  NEW.hash := raise112.audit_hash(NEW);
  RETURN NEW;
END $$;
CREATE TRIGGER audit_chain BEFORE INSERT ON raise112.audit_event FOR EACH ROW EXECUTE FUNCTION raise112.audit_chain_fn();

CREATE FUNCTION raise112.audit_append_only_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AUDIT_APPEND_ONLY: % refused', TG_OP USING ERRCODE = 'P0001';
END $$;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON raise112.audit_event FOR EACH ROW EXECUTE FUNCTION raise112.audit_append_only_fn();
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON raise112.audit_event FOR EACH STATEMENT EXECUTE FUNCTION raise112.audit_append_only_fn();

-- First position that does not fit (changed, missing or reordered), or NULL. Rows cut off the end leave a valid shorter
-- chain, so callers compare events and head_hash with an earlier reading.
CREATE FUNCTION raise112.audit_verify(OUT events bigint, OUT head_hash text, OUT first_bad bigint) LANGUAGE sql STABLE AS $$
  WITH c AS (
    SELECT e.position, e.hash, e.prev_hash, raise112.audit_hash(e) AS expected,
           lag(e.hash, 1, 'GENESIS') OVER w AS before, row_number() OVER w AS n
      FROM raise112.audit_event e WINDOW w AS (ORDER BY e.position))
  SELECT count(*), (SELECT hash FROM c ORDER BY position DESC LIMIT 1),
         min(position) FILTER (WHERE hash <> expected OR prev_hash <> before OR position <> n)
    FROM c
$$;
