-- RAISE-112 P06: the risk score, its rules, what the source systems said, and officers' overrides.

-- Every version of the rules ever used. Version 1 is the approved p01/scoring.yaml; bands hold the lowest score of each colour.
CREATE TABLE raise112.score_rule_version (
  version integer PRIMARY KEY,
  rules jsonb NOT NULL,
  reason text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO raise112.score_rule_version (version, rules, reason, created_by) VALUES (1, $rules${
 "bands": {
  "GREEN": 0,
  "YELLOW": 26,
  "ORANGE": 51,
  "RED": 76
 },
 "weights": {
  "severity": 25,
  "threat": 20,
  "location": 10,
  "mo": 10,
  "offender": 10,
  "vehicle": 5,
  "time": 5,
  "victim": 10,
  "response": 5
 },
 "levels": {
  "severity": {
   "suspicious_person": 0.3,
   "suspicious_vehicle": 0.3,
   "eve_teasing": 0.5,
   "stalking": 0.6,
   "sexual_harassment": 0.7,
   "chain_snatching": 0.6,
   "bodily_offence": 0.8,
   "robbery": 0.8,
   "dacoity": 1.0,
   "murder": 1.0
  },
  "threat": {
   "none": 0,
   "offender_fled_recently": 0.4,
   "offender_nearby": 0.6,
   "weapon_seen": 0.8,
   "attack_in_progress": 1.0
  },
  "location": {
   "no_similar_90d": 0,
   "one_or_two_2km": 0.4,
   "three_to_five_2km": 0.7,
   "six_or_more_2km": 1.0
  },
  "mo": {
   "none": 0,
   "one_match": 0.5,
   "repeat_pattern": 1.0
  },
  "offender": {
   "none": 0,
   "relevant_nearby": 0.5,
   "relevant_recent_release": 1.0
  },
  "vehicle": {
   "none": 0,
   "described": 0.4,
   "linked_to_crime": 1.0
  },
  "time": {
   "ordinary": 0,
   "matches_past_pattern": 0.5,
   "night_or_isolated": 1.0
  },
  "victim": {
   "adult_group": 0,
   "lone_adult": 0.5,
   "vulnerable": 1.0
  },
  "response": {
   "unit_within_1km": 0,
   "unit_within_3km": 0.5,
   "no_unit_within_3km": 1.0
  }
 },
 "floors": [
  {
   "id": "LIFE_DANGER",
   "band": "RED",
   "any": [
    "attack_in_progress",
    "weapon_used",
    "serious_injury",
    "person_held",
    "child_in_danger"
   ]
  },
  {
   "id": "SERIOUS_THREAT",
   "band": "ORANGE",
   "any": [
    "weapon_seen",
    "being_followed_now",
    "offender_threatening"
   ]
  }
 ],
 "confidence": {
  "bands": {
   "LOW": 0,
   "MEDIUM": 40,
   "HIGH": 70
  },
  "parts": {
   "call_facts_confirmed": 40,
   "location_precision": 20,
   "sources_answered": 25,
   "data_freshness": 15
  }
 }
}$rules$, 'Approved 24 December 2026', 'migration');

-- Last useful answer of each source to the question the score asked. Counts and yes/no only: no person, no FIR.
CREATE TABLE raise112.incident_source (
  incident_id uuid NOT NULL REFERENCES raise112.incident (incident_id) ON DELETE CASCADE,
  source text NOT NULL,
  question text NOT NULL,
  status text NOT NULL,
  asked_at timestamptz NOT NULL,
  finding jsonb NULL,
  answered_at timestamptz NULL,
  PRIMARY KEY (incident_id, source),
  CHECK ((finding IS NULL) = (answered_at IS NULL))
);

-- Every score an incident has had, what changed it, and everything it was made from (AC-RISK-5, AC-RISK-7).
CREATE TABLE raise112.incident_score (
  score_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES raise112.incident (incident_id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  cause text NOT NULL CHECK (cause IN ('CALL', 'AI', 'CATEGORY', 'FACT', 'SOURCES', 'RULES')),
  rule_version integer NOT NULL REFERENCES raise112.score_rule_version (version),
  score smallint NOT NULL CHECK (score BETWEEN 0 AND 100),
  band text NOT NULL CHECK (band IN ('GREEN', 'YELLOW', 'ORANGE', 'RED')),
  confidence smallint NOT NULL CHECK (confidence BETWEEN 0 AND 100),
  inputs jsonb NOT NULL,
  result jsonb NOT NULL
);
CREATE INDEX incident_score_idx ON raise112.incident_score (incident_id, score_id DESC);

-- An officer's colour beside the calculated one; both are kept (AC-RISK-8). band NULL: back to the calculated colour.
CREATE TABLE raise112.score_override (
  override_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES raise112.incident (incident_id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  band text NULL CHECK (band IN ('GREEN', 'YELLOW', 'ORANGE', 'RED')),
  reason text NOT NULL,
  user_id text NOT NULL,
  role_key text NOT NULL,
  calculated_band text NOT NULL,
  calculated_score smallint NOT NULL,
  -- the dangers known then: a new one ends an override that lowered the colour
  safety_facts text[] NOT NULL,
  ended_at timestamptz NULL
);
CREATE INDEX score_override_idx ON raise112.score_override (incident_id, override_id DESC);

-- What lists sort by, and the work still to do. ask_at: when to look at the sources (again).
-- asking: officers are told that answers are still on their way.
ALTER TABLE raise112.incident
  ADD COLUMN risk_rank smallint NOT NULL DEFAULT 0,
  ADD COLUMN risk_rule_version integer NULL,
  ADD COLUMN ask_at timestamptz NULL,
  ADD COLUMN asking boolean NOT NULL DEFAULT false,
  ADD COLUMN ask_attempts smallint NOT NULL DEFAULT 0,
  ADD COLUMN changed_at timestamptz NOT NULL DEFAULT clock_timestamp();
CREATE INDEX incident_ask_idx ON raise112.incident (ask_at) WHERE ask_at IS NOT NULL;
CREATE INDEX incident_unscored_idx ON raise112.incident (received_at DESC) WHERE risk_rule_version IS NULL;

ALTER TABLE raise112.incident_update DROP CONSTRAINT incident_update_kind_check;
ALTER TABLE raise112.incident_update ADD CONSTRAINT incident_update_kind_check CHECK (kind IN ('CALL', 'NOTE', 'CATEGORY', 'FACT', 'SCORE', 'OVERRIDE'));
