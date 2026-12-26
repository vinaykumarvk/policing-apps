-- RAISE-112 P11: how long working data is kept. The department changes the periods; every version stays on record.
CREATE TABLE raise112.retention_version (
  version integer PRIMARY KEY,
  -- unit suggestions that nobody accepted, changed or rejected: days after they were made
  advice_days integer NOT NULL CHECK (advice_days BETWEEN 7 AND 3650),
  -- sightings of a watched vehicle that no officer marked as used: days after the watch ended
  sighting_days integer NOT NULL CHECK (sighting_days BETWEEN 7 AND 3650),
  reason text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO raise112.retention_version (version, advice_days, sighting_days, reason, created_by) VALUES (1, 30, 90, 'First values, to be confirmed by the department', 'system');

ALTER TABLE raise112.vehicle_sighting ADD COLUMN used_by text NULL, ADD COLUMN used_at timestamptz NULL, ADD CHECK ((used_by IS NULL) = (used_at IS NULL));

-- The only way in which the service can delete these records: it holds no right to delete from the tables. Nothing of an
-- incident that is still open goes. A shorter period counts only after a day, because what is deleted does not come back.
CREATE FUNCTION raise112.apply_retention(batch integer) RETURNS TABLE (advices integer, sightings integer, incidents uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  keep_advice integer;
  keep_sighting integer;
  picked uuid[];
  of_advice uuid[];
  of_sighting uuid[];
BEGIN
  SELECT max(v.advice_days), max(v.sighting_days) INTO keep_advice, keep_sighting FROM raise112.retention_version v
   WHERE v.version >= COALESCE((SELECT max(o.version) FROM raise112.retention_version o WHERE o.created_at <= clock_timestamp() - interval '1 day'), 1);

  -- locked first and looked at again after: a decision saved in between must not go with its suggestion
  picked := ARRAY(SELECT a.advice_id FROM raise112.patrol_advice a JOIN raise112.incident_feedback f ON f.incident_id = a.incident_id
       WHERE a.at < clock_timestamp() - keep_advice * interval '1 day' AND NOT EXISTS (SELECT 1 FROM raise112.patrol_decision d WHERE d.advice_id = a.advice_id)
       LIMIT batch FOR UPDATE OF a SKIP LOCKED);
  WITH gone AS (
    DELETE FROM raise112.patrol_advice a WHERE a.advice_id = ANY(picked) AND NOT EXISTS (SELECT 1 FROM raise112.patrol_decision d WHERE d.advice_id = a.advice_id)
    RETURNING a.incident_id)
  SELECT count(*), COALESCE(array_agg(DISTINCT g.incident_id), '{}') INTO advices, of_advice FROM gone g;

  WITH gone AS (
    DELETE FROM raise112.vehicle_sighting s USING raise112.vehicle_watch w WHERE w.watch_id = s.watch_id AND (s.watch_id, s.seen_at) IN (
      SELECT x.watch_id, x.seen_at FROM raise112.vehicle_sighting x JOIN raise112.vehicle_watch y ON y.watch_id = x.watch_id JOIN raise112.incident_feedback f ON f.incident_id = y.incident_id
       WHERE x.used_at IS NULL AND y.ends_at < clock_timestamp() - keep_sighting * interval '1 day'
       LIMIT batch FOR UPDATE OF x SKIP LOCKED)
    RETURNING w.incident_id)
  SELECT count(*), COALESCE(array_agg(DISTINCT g.incident_id), '{}') INTO sightings, of_sighting FROM gone g;

  -- the timeline and the packs repeat them: what has no sighting any more goes there too
  DELETE FROM raise112.incident_update u WHERE u.incident_id = ANY(of_sighting) AND u.kind = 'VEHICLE' AND u.body->>'action' IN ('SEEN', 'USED', 'UNUSED')
    AND NOT EXISTS (SELECT 1 FROM raise112.vehicle_sighting s JOIN raise112.vehicle_watch w ON w.watch_id = s.watch_id
                     WHERE w.incident_id = u.incident_id AND w.registration = u.body->>'registration' AND s.seen_at = (u.body->>'seenAt')::timestamptz);
  UPDATE raise112.investigation_pack p SET content = p.content || jsonb_build_object(
    'watches', (SELECT COALESCE(jsonb_agg(w.x || jsonb_build_object('sightings', (
        SELECT COALESCE(jsonb_agg(s.x ORDER BY s.n), '[]') FROM jsonb_array_elements(CASE jsonb_typeof(w.x->'sightings') WHEN 'array' THEN w.x->'sightings' ELSE '[]' END) WITH ORDINALITY s(x, n)
         WHERE EXISTS (SELECT 1 FROM raise112.vehicle_sighting k WHERE k.watch_id = (w.x->>'watchId')::uuid AND k.seen_at = (s.x->>'seenAt')::timestamptz))) ORDER BY w.n), '[]')
      FROM jsonb_array_elements(CASE jsonb_typeof(p.content->'watches') WHEN 'array' THEN p.content->'watches' ELSE '[]' END) WITH ORDINALITY w(x, n)),
    'timeline', (SELECT COALESCE(jsonb_agg(l.x ORDER BY l.n), '[]') FROM jsonb_array_elements(CASE jsonb_typeof(p.content->'timeline') WHEN 'array' THEN p.content->'timeline' ELSE '[]' END) WITH ORDINALITY l(x, n)
      WHERE NOT (l.x->>'kind' = 'VEHICLE' AND l.x->'body'->>'action' IN ('SEEN', 'USED', 'UNUSED')) OR EXISTS (
        SELECT 1 FROM raise112.vehicle_sighting s JOIN raise112.vehicle_watch w ON w.watch_id = s.watch_id
         WHERE w.incident_id = p.incident_id AND w.registration = l.x->'body'->>'registration' AND s.seen_at = (l.x->'body'->>'seenAt')::timestamptz)))
   WHERE p.incident_id = ANY(of_sighting) AND p.content IS NOT NULL;

  incidents := ARRAY(SELECT DISTINCT unnest(of_advice || of_sighting));
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION raise112.apply_retention(integer) FROM PUBLIC;

-- The kind of incident as understood now, for the filter of the command centre. The order is that of understanding/store.ts:
-- call taker first, then the newest call version, then AI over word rules over 112's own category.
ALTER TABLE raise112.incident ADD COLUMN category text NULL;
CREATE FUNCTION raise112.incident_category_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE raise112.incident SET category = (
    SELECT c.category FROM raise112.incident_category c WHERE c.incident_id = NEW.incident_id
     ORDER BY (c.origin = 'CALL_TAKER') DESC, CASE WHEN c.origin = 'CALL_TAKER' THEN c.category_id END DESC, c.source_version DESC,
       array_position(ARRAY['AI', 'RULES', 'SYSTEM_112'], c.origin), c.category_id DESC LIMIT 1)
   WHERE incident_id = NEW.incident_id;
  RETURN NULL;
END $$;
CREATE TRIGGER incident_category_new AFTER INSERT ON raise112.incident_category FOR EACH ROW EXECUTE FUNCTION raise112.incident_category_fn();
UPDATE raise112.incident i SET category = (
  SELECT c.category FROM raise112.incident_category c WHERE c.incident_id = i.incident_id
   ORDER BY (c.origin = 'CALL_TAKER') DESC, CASE WHEN c.origin = 'CALL_TAKER' THEN c.category_id END DESC, c.source_version DESC,
     array_position(ARRAY['AI', 'RULES', 'SYSTEM_112'], c.origin), c.category_id DESC LIMIT 1);
