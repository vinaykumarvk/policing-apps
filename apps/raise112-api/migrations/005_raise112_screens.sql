-- RAISE-112 P09: who can be put on an incident, and a signal to open screens when an incident changes.

-- Officers who have opened RAISE-112, with the roles and area of their last visit. Only for choosing whom to assign: what
-- an officer may see is always decided by their own sign-in.
CREATE TABLE raise112.officer (
  user_id text PRIMARY KEY,
  username text NOT NULL,
  roles text[] NOT NULL,
  scope text[] NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX officer_seen_idx ON raise112.officer (seen_at DESC);

ALTER TABLE raise112.incident_update DROP CONSTRAINT incident_update_kind_check;
ALTER TABLE raise112.incident_update ADD CONSTRAINT incident_update_kind_check CHECK (kind IN ('CALL', 'NOTE', 'CATEGORY', 'FACT', 'SCORE', 'OVERRIDE', 'PATROL', 'VEHICLE', 'ASSIGN'));

-- Sent when the change is committed. It carries only the incident's id; each server decides whom it may tell.
CREATE FUNCTION raise112.incident_changed_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('raise112_incident', NEW.incident_id::text);
  RETURN NULL;
END $$;
CREATE TRIGGER incident_new AFTER INSERT ON raise112.incident FOR EACH ROW EXECUTE FUNCTION raise112.incident_changed_fn();
CREATE TRIGGER incident_changed AFTER UPDATE ON raise112.incident FOR EACH ROW
  WHEN (OLD.changed_at IS DISTINCT FROM NEW.changed_at OR OLD.area_path IS DISTINCT FROM NEW.area_path) EXECUTE FUNCTION raise112.incident_changed_fn();

-- Whether a unit was chosen for another incident later is asked for every incident in a list.
CREATE INDEX patrol_decision_chosen_idx ON raise112.patrol_decision (chosen_unit, at) WHERE chosen_unit IS NOT NULL;
