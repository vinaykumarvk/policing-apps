-- RAISE-112 P10: investigation pack, tasks, evidence, and the feedback given when an incident is closed.

-- A snapshot, exactly as the officer reads it. The newest one counts; older ones stay. It holds no names of suspects: those
-- are shown only against a reason, each time (AC-07-5).
CREATE TABLE raise112.investigation_pack (
  pack_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES raise112.incident (incident_id) ON DELETE CASCADE,
  -- NULL: made by the system because the incident is Red
  asked_by text NULL,
  asked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- a lease: making it moves it on, so that two servers do not make one pack twice
  make_at timestamptz NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0,
  made_at timestamptz NULL,
  content jsonb NULL,
  CHECK ((made_at IS NULL) = (content IS NULL))
);
CREATE INDEX investigation_pack_incident_idx ON raise112.investigation_pack (incident_id, asked_at DESC);
CREATE INDEX investigation_pack_due_idx ON raise112.investigation_pack (make_at) WHERE make_at IS NOT NULL;
-- one pack at a time is under way for an incident, and the system asks for one only once
CREATE UNIQUE INDEX investigation_pack_open_idx ON raise112.investigation_pack (incident_id) WHERE made_at IS NULL;
CREATE UNIQUE INDEX investigation_pack_auto_idx ON raise112.investigation_pack (incident_id) WHERE asked_by IS NULL;

-- Suggested by fixed rules. Nobody has to do anything until an officer accepts it (AC-TASK-1).
CREATE TABLE raise112.investigation_task (
  task_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES raise112.incident (incident_id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('CAMERA', 'VEHICLE', 'ANPR', 'RELEASED', 'DESCRIPTION', 'NEIGHBOURS')),
  -- what it is about, such as one camera; the same thing is suggested once, also when it was rejected
  subject text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  priority text NOT NULL CHECK (priority IN ('HIGH', 'MEDIUM', 'LOW')),
  due_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'SUGGESTED' CHECK (state IN ('SUGGESTED', 'ACCEPTED', 'REJECTED', 'DONE')),
  owner_id text NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at timestamptz NULL,
  UNIQUE (incident_id, kind, subject),
  CHECK (state NOT IN ('ACCEPTED', 'DONE') OR owner_id IS NOT NULL)
);

CREATE TABLE raise112.investigation_evidence (
  evidence_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES raise112.incident (incident_id) ON DELETE CASCADE,
  task_id uuid NULL REFERENCES raise112.investigation_task (task_id) ON DELETE CASCADE,
  name text NOT NULL,
  media_type text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 7340032),
  sha256 text NOT NULL,
  content bytea NOT NULL,
  user_id text NOT NULL,
  added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (incident_id, sha256)
);

-- The seven questions, asked when an incident is closed. Nothing reads them to change a rule (AC-FB-1).
CREATE TABLE raise112.incident_feedback (
  incident_id uuid PRIMARY KEY REFERENCES raise112.incident (incident_id) ON DELETE CASCADE,
  answers jsonb NOT NULL,
  note text NULL,
  rule_version integer NULL,
  user_id text NOT NULL,
  role_key text NOT NULL,
  closed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE raise112.incident_update DROP CONSTRAINT incident_update_kind_check;
ALTER TABLE raise112.incident_update ADD CONSTRAINT incident_update_kind_check CHECK (kind IN ('CALL', 'NOTE', 'CATEGORY', 'FACT', 'SCORE', 'OVERRIDE', 'PATROL', 'VEHICLE', 'ASSIGN', 'PACK', 'TASK', 'EVIDENCE', 'CLOSED'));
