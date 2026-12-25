-- RAISE-112 P08: patrol advice with the dispatcher's decisions, and watched vehicles with their sightings.

-- What was recommended, exactly as shown, so that a decision can be held against it.
CREATE TABLE raise112.patrol_advice (
  advice_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES raise112.incident (incident_id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  user_id text NOT NULL,
  advice jsonb NOT NULL
);
CREATE INDEX patrol_advice_idx ON raise112.patrol_advice (incident_id, at DESC);

-- A dispatcher's decision. It is a record only: nothing is sent to any unit from here (AC-PAT-3).
CREATE TABLE raise112.patrol_decision (
  advice_id uuid NOT NULL REFERENCES raise112.patrol_advice (advice_id) ON DELETE CASCADE,
  slot text NOT NULL CHECK (slot IN ('MAIN', 'BACKUP', 'INTERCEPT')),
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  action text NOT NULL CHECK (action IN ('ACCEPT', 'CHANGE', 'REJECT')),
  suggested_unit text NULL,
  chosen_unit text NULL,
  reason text NULL,
  user_id text NOT NULL,
  PRIMARY KEY (advice_id, slot),
  CHECK ((action = 'REJECT') = (chosen_unit IS NULL))
);
CREATE UNIQUE INDEX patrol_decision_unit_idx ON raise112.patrol_decision (advice_id, chosen_unit) WHERE chosen_unit IS NOT NULL;

CREATE TABLE raise112.vehicle_watch (
  watch_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES raise112.incident (incident_id) ON DELETE CASCADE,
  registration text NOT NULL,
  reason text NOT NULL,
  user_id text NOT NULL,
  role_key text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ends_at timestamptz NOT NULL,
  -- when to ask next; asking moves it on, so that two servers do not ask twice
  ask_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  answered_at timestamptz NULL,
  -- the source has stopped answering, and officers are told so
  failing boolean NOT NULL DEFAULT false
);
CREATE INDEX vehicle_watch_ask_idx ON raise112.vehicle_watch (ask_at, ends_at);
CREATE INDEX vehicle_watch_incident_idx ON raise112.vehicle_watch (incident_id);

CREATE TABLE raise112.vehicle_sighting (
  watch_id uuid NOT NULL REFERENCES raise112.vehicle_watch (watch_id) ON DELETE CASCADE,
  seen_at timestamptz NOT NULL,
  sighting jsonb NOT NULL,
  found_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (watch_id, seen_at)
);

ALTER TABLE raise112.incident_update DROP CONSTRAINT incident_update_kind_check;
ALTER TABLE raise112.incident_update ADD CONSTRAINT incident_update_kind_check CHECK (kind IN ('CALL', 'NOTE', 'CATEGORY', 'FACT', 'SCORE', 'OVERRIDE', 'PATROL', 'VEHICLE'));
