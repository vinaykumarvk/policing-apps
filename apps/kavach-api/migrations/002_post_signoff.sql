-- AP KAVACH data model — kavach DB constraints that depend on the sign-off gate.
-- Apply order on `kavach`: schema-kavach.sql → schema-ai-signoff.sql → this file.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_rec_output') THEN
    ALTER TABLE kavach.recommendation ADD CONSTRAINT fk_rec_output FOREIGN KEY (output_id) REFERENCES public.ai_output (output_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_risk_output') THEN
    ALTER TABLE analytics.risk_score ADD CONSTRAINT fk_risk_output FOREIGN KEY (output_id) REFERENCES public.ai_output (output_id);
  END IF;
  -- The issue references a sign-off OF THE SAME OUTPUT (composite FK to ai_signoff_id_output_uq).
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_issue_signoff') THEN
    ALTER TABLE kavach.recommendation_issue ADD CONSTRAINT fk_issue_signoff
      FOREIGN KEY (signoff_id, output_id) REFERENCES public.ai_signoff (signoff_id, output_id);
  END IF;
END $$;

-- AC-014-2: an issue's output must be the recommendation's own output, and usable (signed CONCUR/MODIFY).
CREATE OR REPLACE FUNCTION kavach.recommendation_issue_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r kavach.recommendation;
BEGIN
  SELECT * INTO r FROM kavach.recommendation WHERE recommendation_id = NEW.recommendation_id;
  IF r.output_id IS DISTINCT FROM NEW.output_id THEN RAISE EXCEPTION 'RECOMMENDATION_OUTPUT_MISMATCH' USING ERRCODE = 'P0001'; END IF;
  IF NOT public.ai_output_is_usable(NEW.output_id) THEN RAISE EXCEPTION 'RECOMMENDATION_NOT_SIGNED' USING ERRCODE = 'P0001'; END IF;
  -- CAV-B10 / FR-014 D-15: no issue after the end of the shift (expires_at = end of shift = output expiry)
  IF r.expires_at <= now() THEN RAISE EXCEPTION 'RECOMMENDATION_NOT_SIGNED: shift ended' USING ERRCODE = 'P0001'; END IF;
  NEW.issued_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_recommendation_issue_guard ON kavach.recommendation_issue;
CREATE TRIGGER trg_recommendation_issue_guard BEFORE INSERT ON kavach.recommendation_issue
  FOR EACH ROW EXECUTE FUNCTION kavach.recommendation_issue_guard_fn();

-- Gate B attempt 2 F-002 / F-007: a recommendation is bound to ONE patrol-recommendation output covering its
-- district with the same expiry, and nothing about it can change once created; issues are permanent.
CREATE OR REPLACE FUNCTION kavach.recommendation_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o public.ai_output;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'RECOMMENDATION_IMMUTABLE' USING ERRCODE = 'P0001'; END IF;
  SELECT * INTO o FROM public.ai_output WHERE output_id = NEW.output_id;
  IF o.output_type IS DISTINCT FROM 'PATROL_RECOMMENDATION' THEN RAISE EXCEPTION 'RECOMMENDATION_OUTPUT_TYPE' USING ERRCODE = 'P0001'; END IF;
  IF NOT (NEW.district_path <@ o.node_path) THEN RAISE EXCEPTION 'RECOMMENDATION_OUTPUT_SCOPE' USING ERRCODE = 'P0001'; END IF;
  IF NEW.expires_at IS DISTINCT FROM o.expires_at THEN RAISE EXCEPTION 'RECOMMENDATION_EXPIRY_MISMATCH' USING ERRCODE = 'P0001'; END IF;
  IF o.status <> 'PENDING_REVIEW' THEN RAISE EXCEPTION 'RECOMMENDATION_OUTPUT_NOT_PENDING' USING ERRCODE = 'P0001'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_recommendation_guard ON kavach.recommendation;
CREATE TRIGGER trg_recommendation_guard BEFORE INSERT OR UPDATE OR DELETE ON kavach.recommendation
  FOR EACH ROW EXECUTE FUNCTION kavach.recommendation_guard_fn();

-- Allocation rows may be added only while the output awaits review (so the signer sees the final content).
CREATE OR REPLACE FUNCTION kavach.recommendation_area_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'RECOMMENDATION_IMMUTABLE' USING ERRCODE = 'P0001'; END IF;
  IF (SELECT o.status FROM kavach.recommendation r JOIN public.ai_output o ON o.output_id = r.output_id
       WHERE r.recommendation_id = NEW.recommendation_id) IS DISTINCT FROM 'PENDING_REVIEW' THEN
    RAISE EXCEPTION 'RECOMMENDATION_IMMUTABLE' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_recommendation_area_guard ON kavach.recommendation_area;
CREATE TRIGGER trg_recommendation_area_guard BEFORE INSERT OR UPDATE OR DELETE ON kavach.recommendation_area
  FOR EACH ROW EXECUTE FUNCTION kavach.recommendation_area_guard_fn();

CREATE OR REPLACE FUNCTION kavach.recommendation_issue_immutable_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'RECOMMENDATION_ISSUE_IMMUTABLE' USING ERRCODE = 'P0001'; END $$;
DROP TRIGGER IF EXISTS trg_recommendation_issue_immutable ON kavach.recommendation_issue;
CREATE TRIGGER trg_recommendation_issue_immutable BEFORE UPDATE OR DELETE ON kavach.recommendation_issue
  FOR EACH ROW EXECUTE FUNCTION kavach.recommendation_issue_immutable_fn();
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['recommendation','recommendation_area','recommendation_issue'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_no_truncate ON kavach.%I', t);
    EXECUTE format('CREATE TRIGGER trg_no_truncate BEFORE TRUNCATE ON kavach.%I FOR EACH STATEMENT EXECUTE FUNCTION public.ai_gate_no_truncate_fn()', t);
  END LOOP;
END $$;

-- CAV-B09 / FR-010 §3.2: the only way serving code reads risk scores — usable (signed CONCUR/MODIFY) outputs only.
CREATE OR REPLACE VIEW analytics.v_risk_score_usable AS
SELECT r.* FROM analytics.risk_score r
 WHERE r.output_id IS NOT NULL AND public.ai_output_is_usable(r.output_id);
CREATE INDEX IF NOT EXISTS ix_risk_score_output ON analytics.risk_score (output_id);
