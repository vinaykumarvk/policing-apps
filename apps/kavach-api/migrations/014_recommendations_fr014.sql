-- FR-014 patrol and resource recommendations (LLD FR-014 §3.2, amendment A-3; D-15; DATA_MODEL §10 CAV-B10 FR-014 part).
-- Idempotent: on a database built from 001_kavach_schema.sql + 002_post_signoff.sql (byte copies of the data model, which
-- already carry A-3) every statement is a no-op re-definition; it keeps the FR-014 objects declared in their own migration
-- as the LLD lists them. Grants (station_strength, recommendation INSERT for kavach_api_runtime / kavach_worker_runtime,
-- hierarchy_node_ref for kavach_analytics_runtime) live in migrations-grants/grants.sql (data-model/schema-roles.sql
-- "FR-014"), applied on every run.

-- D-15 / CAV-B10: no issue after the end of the shift (trigger trg_recommendation_issue_guard already points at this
-- function). Function body identical to schema-kavach-post-signoff.sql.
CREATE OR REPLACE FUNCTION kavach.recommendation_issue_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r kavach.recommendation;
BEGIN
  SELECT * INTO r FROM kavach.recommendation WHERE recommendation_id = NEW.recommendation_id;
  IF r.output_id IS DISTINCT FROM NEW.output_id THEN RAISE EXCEPTION 'RECOMMENDATION_OUTPUT_MISMATCH' USING ERRCODE = 'P0001'; END IF;
  IF NOT public.ai_output_is_usable(NEW.output_id) THEN RAISE EXCEPTION 'RECOMMENDATION_NOT_SIGNED' USING ERRCODE = 'P0001'; END IF;
  -- OI-06 / CAV-B10: expires_at = end of shift (Asia/Kolkata); issuing after it is refused here, not only in the API
  IF r.expires_at <= now() THEN RAISE EXCEPTION 'RECOMMENDATION_NOT_SIGNED: shift ended' USING ERRCODE = 'P0001'; END IF;
  NEW.issued_at := now();                                           -- server time, never the client's
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_recommendation_issue_guard ON kavach.recommendation_issue;
CREATE TRIGGER trg_recommendation_issue_guard BEFORE INSERT ON kavach.recommendation_issue
  FOR EACH ROW EXECUTE FUNCTION kavach.recommendation_issue_guard_fn();

CREATE INDEX IF NOT EXISTS ix_recommendation_district_slot ON kavach.recommendation (district_path, shift_date, shift);
CREATE INDEX IF NOT EXISTS ix_recommendation_expires ON kavach.recommendation (expires_at DESC, recommendation_id DESC);
CREATE INDEX IF NOT EXISTS ix_recommendation_area_ps ON kavach.recommendation_area (ps_cd);
