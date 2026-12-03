-- FR-013 evaluation harness (LLD FR-013 §3.2, amendment A-1; D-2, D-3, D-4). Idempotent: on a database built from
-- 001_kavach_schema.sql (byte copy of data-model/schema-kavach.sql, which already carries A-1) every statement is a
-- no-op; it keeps the FR-013 objects declared in their own migration as the LLD lists them. The function body is
-- identical to schema-kavach.sql's. Grants (EXECUTE to kavach_api_runtime / kavach_analytics_runtime, evaluation
-- table grants) live in migrations-grants/grants.sql (data-model/schema-roles.sql "kavach runtime"), applied on every run.
ALTER TABLE kavach.evaluation_run ADD COLUMN IF NOT EXISTS uat_report jsonb;                 -- D-4
CREATE UNIQUE INDEX IF NOT EXISTS ux_eval_run_running
  ON kavach.evaluation_run (model_version_id, eval_set_id) WHERE status = 'RUNNING';      -- D-2
CREATE INDEX IF NOT EXISTS ix_eval_run_started ON kavach.evaluation_run (started_at DESC, eval_run_id DESC);
CREATE INDEX IF NOT EXISTS ix_eval_run_model ON kavach.evaluation_run (model_version_id, started_at DESC);

-- D-3: T-ER-01 + T-MV-01..05 in one place (SM-EVALUATION-RUN, SM-MODEL-VERSION). The caller has inserted the
-- evaluation_metric / fairness_metric rows in the same transaction. NOT_FOUND / CONFLICT are internal signals.
CREATE OR REPLACE FUNCTION kavach.complete_evaluation_run(p_run uuid, p_passed boolean, p_report jsonb, p_report_uri text)
RETURNS TABLE (status_before text, status_after text, transitions text[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = kavach, public, pg_temp AS $$   -- AM-013-1: the only writer of model_version.status
DECLARE r kavach.evaluation_run; mv kavach.model_version; t text[] := '{}'; prev uuid;
BEGIN
  SELECT * INTO r FROM kavach.evaluation_run WHERE eval_run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0001'; END IF;
  IF r.status <> 'RUNNING' THEN RAISE EXCEPTION 'CONFLICT' USING ERRCODE = 'P0001'; END IF;
  IF p_passed IS NULL THEN RAISE EXCEPTION 'CONFLICT' USING ERRCODE = 'P0001'; END IF;
  PERFORM 1 FROM kavach.model_version
    WHERE model_name = (SELECT model_name FROM kavach.model_version WHERE model_version_id = r.model_version_id)
    ORDER BY model_version_id FOR UPDATE;
  SELECT * INTO mv FROM kavach.model_version WHERE model_version_id = r.model_version_id;
  UPDATE kavach.evaluation_run
     SET status = 'COMPLETED', passed = p_passed, finished_at = now(), uat_report = p_report, uat_report_uri = p_report_uri
   WHERE eval_run_id = p_run;                                                               -- T-ER-01
  IF p_passed AND mv.status = 'CANDIDATE' THEN
    UPDATE kavach.model_version SET status = 'RETIRED'
     WHERE model_name = mv.model_name AND status = 'APPROVED' AND model_version_id <> mv.model_version_id;
    IF FOUND THEN t := t || 'T-MV-03'::text; END IF;
    UPDATE kavach.model_version SET status = 'APPROVED' WHERE model_version_id = mv.model_version_id;
    t := t || 'T-MV-01'::text;
  ELSIF NOT p_passed AND mv.status = 'CANDIDATE' THEN
    UPDATE kavach.model_version SET status = 'REJECTED' WHERE model_version_id = mv.model_version_id;
    t := t || 'T-MV-02'::text;
  ELSIF NOT p_passed AND mv.status = 'APPROVED' THEN
    UPDATE kavach.model_version SET status = 'REJECTED' WHERE model_version_id = mv.model_version_id;
    t := t || 'T-MV-04'::text;
    SELECT model_version_id INTO prev FROM kavach.model_version
     WHERE model_name = mv.model_name AND status = 'RETIRED' ORDER BY created_at DESC, model_version_id DESC LIMIT 1;
    IF prev IS NOT NULL THEN
      UPDATE kavach.model_version SET status = 'APPROVED' WHERE model_version_id = prev;
      t := t || 'T-MV-05'::text;
    END IF;
  END IF;   -- passed on APPROVED: no change; RETIRED / REJECTED versions are never changed by an evaluation
  RETURN QUERY SELECT mv.status::text,
                      (SELECT m.status::text FROM kavach.model_version m WHERE m.model_version_id = mv.model_version_id), t;
END $$;
REVOKE ALL ON FUNCTION kavach.complete_evaluation_run(uuid, boolean, jsonb, text) FROM PUBLIC;

-- AM-013-1 (P17 review, operator decision 2026-12-03): a model version is born CANDIDATE; only
-- kavach.complete_evaluation_run (SECURITY DEFINER above, owner = migrator) changes status. Same DDL as the end of
-- data-model/schema-kavach.sql; runtime grants (column-limited UPDATE without status, analytics INSERT on
-- evaluation_set) are in migrations-grants/grants.sql. The table-wide UPDATE granted earlier by 012 is revoked here so
-- that grants.sql's column-level grant is the only UPDATE right left (grants.sql runs after every migration).
CREATE OR REPLACE FUNCTION kavach.model_version_insert_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.status := 'CANDIDATE'; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS trg_model_version_insert_guard ON kavach.model_version;
CREATE TRIGGER trg_model_version_insert_guard BEFORE INSERT ON kavach.model_version
  FOR EACH ROW EXECUTE FUNCTION kavach.model_version_insert_guard_fn();
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kavach_analytics_runtime') THEN
    REVOKE UPDATE ON kavach.model_version FROM kavach_analytics_runtime;
  END IF;
END $$;
