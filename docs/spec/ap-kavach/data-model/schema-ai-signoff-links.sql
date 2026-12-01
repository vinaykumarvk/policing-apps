-- AP KAVACH data model — link existing AI-output / approval tables to the sign-off gate (AC-012-6)
-- Apply AFTER schema-ai-signoff.sql, per database (shipped as packages/ai-signoff migration 002, per-app section).
-- Live review-state CHECKs are NOT changed; DATA_MODEL.md §3.1 maps them to gate states.

-- ═════════════ dopams ═════════════
ALTER TABLE escalation_request    ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE legal_mapping         ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE classification_result ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE unocross_draft        ADD COLUMN IF NOT EXISTS ai_output_id uuid;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_escalation_request_ai_output') THEN
    ALTER TABLE escalation_request ADD CONSTRAINT fk_escalation_request_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_legal_mapping_ai_output') THEN
    ALTER TABLE legal_mapping ADD CONSTRAINT fk_legal_mapping_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_classification_result_ai_output') THEN
    ALTER TABLE classification_result ADD CONSTRAINT fk_classification_result_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_unocross_draft_ai_output') THEN
    ALTER TABLE unocross_draft ADD CONSTRAINT fk_unocross_draft_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
END $$;

-- ═════════════ Gate enforcement on legacy actions (Gate B attempt 2 F-004) ═════════════
-- Each trigger fires when a row ENTERS its approved / confirmed / published state (or is inserted in it) and
-- calls ai_gate_require(): a linked, usable (signed CONCUR/MODIFY) output of an allowed type is required.
-- Officer-originated rows (MANUAL mappings, non-AI reports, human classifications) are not gated.
-- The apps must raise/link the ai_output before the approve step; this ships together with the FR-012 code.

-- ── dopams ──
CREATE OR REPLACE FUNCTION gate_escalation_request_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'APPROVED' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'APPROVED') THEN
    PERFORM ai_gate_require(NEW.ai_output_id, ARRAY['ESCALATION']);
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION gate_dopams_legal_mapping_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mapping_source = 'AUTO'
     AND (NEW.confirmed IS TRUE OR NEW.reviewer_status = 'APPROVED')
     AND (TG_OP = 'INSERT' OR NOT (OLD.confirmed IS TRUE OR OLD.reviewer_status = 'APPROVED')) THEN
    PERFORM ai_gate_require(NEW.ai_output_id, ARRAY['LEGAL_SECTION_SUGGESTION']);
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION gate_unocross_draft_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state_id = 'APPROVED' AND (TG_OP = 'INSERT' OR OLD.state_id IS DISTINCT FROM 'APPROVED') THEN
    PERFORM ai_gate_require(NEW.ai_output_id, ARRAY['DRAFTED_DOCUMENT']);
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  IF to_regclass('escalation_request') IS NOT NULL AND to_regclass('unocross_draft') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_gate ON escalation_request;
    CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON escalation_request FOR EACH ROW EXECUTE FUNCTION gate_escalation_request_fn();
    DROP TRIGGER IF EXISTS trg_gate ON legal_mapping;
    CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON legal_mapping FOR EACH ROW EXECUTE FUNCTION gate_dopams_legal_mapping_fn();
    DROP TRIGGER IF EXISTS trg_gate ON unocross_draft;
    CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON unocross_draft FOR EACH ROW EXECUTE FUNCTION gate_unocross_draft_fn();
  END IF;
END $$;

-- ═════════════ forensic ═════════════
ALTER TABLE legal_mapping ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE ai_finding    ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE report        ADD COLUMN IF NOT EXISTS ai_output_id uuid;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_legal_mapping_ai_output') THEN
    ALTER TABLE legal_mapping ADD CONSTRAINT fk_legal_mapping_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_ai_finding_ai_output') THEN
    ALTER TABLE ai_finding ADD CONSTRAINT fk_ai_finding_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_report_ai_output') THEN
    ALTER TABLE report ADD CONSTRAINT fk_report_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
END $$;

ALTER TABLE report ADD COLUMN IF NOT EXISTS ai_assisted boolean NOT NULL DEFAULT false;   -- set by the app when an LLM drafted any part
CREATE OR REPLACE FUNCTION gate_forensic_legal_mapping_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mapping_source = 'AUTO' AND NEW.state_id = 'CONFIRMED' AND (TG_OP = 'INSERT' OR OLD.state_id IS DISTINCT FROM 'CONFIRMED') THEN
    PERFORM ai_gate_require(NEW.ai_output_id, ARRAY['LEGAL_SECTION_SUGGESTION']);
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION gate_ai_finding_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state_id <> 'UNREVIEWED' AND (TG_OP = 'INSERT' OR OLD.state_id = 'UNREVIEWED') THEN
    PERFORM ai_gate_require(NEW.ai_output_id, ARRAY['SUSPECT_LINK','RISK_FLAG']);
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION gate_forensic_report_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ai_assisted AND (NEW.approved_by IS NOT NULL OR NEW.published_at IS NOT NULL)
     AND (TG_OP = 'INSERT' OR (OLD.approved_by IS NULL AND OLD.published_at IS NULL) OR NOT OLD.ai_assisted) THEN
    PERFORM ai_gate_require(NEW.ai_output_id, ARRAY['DRAFTED_DOCUMENT']);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_gate ON legal_mapping;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON legal_mapping FOR EACH ROW EXECUTE FUNCTION gate_forensic_legal_mapping_fn();
DROP TRIGGER IF EXISTS trg_gate ON ai_finding;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON ai_finding FOR EACH ROW EXECUTE FUNCTION gate_ai_finding_fn();
DROP TRIGGER IF EXISTS trg_gate ON report;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON report FOR EACH ROW EXECUTE FUNCTION gate_forensic_report_fn();

-- ═════════════ social_media ═════════════
ALTER TABLE legal_mapping         ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE classification_result ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE report_instance       ADD COLUMN IF NOT EXISTS ai_output_id uuid;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_legal_mapping_ai_output') THEN
    ALTER TABLE legal_mapping ADD CONSTRAINT fk_legal_mapping_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_classification_result_ai_output') THEN
    ALTER TABLE classification_result ADD CONSTRAINT fk_classification_result_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_report_instance_ai_output') THEN
    ALTER TABLE report_instance ADD CONSTRAINT fk_report_instance_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
END $$;

ALTER TABLE report_instance ADD COLUMN IF NOT EXISTS ai_assisted boolean NOT NULL DEFAULT false;
CREATE OR REPLACE FUNCTION gate_sm_legal_mapping_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mapping_source = 'AUTO' AND NEW.reviewer_status = 'APPROVED' AND (TG_OP = 'INSERT' OR OLD.reviewer_status IS DISTINCT FROM 'APPROVED') THEN
    PERFORM ai_gate_require(NEW.ai_output_id, ARRAY['LEGAL_SECTION_SUGGESTION']);
  END IF;
  RETURN NEW;
END $$;
-- AI-made classifications (LLM or SYSTEM) can only be marked REVIEWED (i.e. relied on) with a signed RISK_FLAG.
CREATE OR REPLACE FUNCTION gate_sm_classification_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.classified_by_llm IS TRUE OR NEW.classified_by = 'SYSTEM') AND NEW.review_status = 'REVIEWED'
     AND (TG_OP = 'INSERT' OR OLD.review_status IS DISTINCT FROM 'REVIEWED') THEN
    PERFORM ai_gate_require(NEW.ai_output_id, ARRAY['RISK_FLAG']);
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION gate_report_instance_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ai_assisted AND NEW.approved_by IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.approved_by IS NULL OR NOT OLD.ai_assisted) THEN
    PERFORM ai_gate_require(NEW.ai_output_id, ARRAY['DRAFTED_DOCUMENT']);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_gate ON legal_mapping;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON legal_mapping FOR EACH ROW EXECUTE FUNCTION gate_sm_legal_mapping_fn();
DROP TRIGGER IF EXISTS trg_gate ON classification_result;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON classification_result FOR EACH ROW EXECUTE FUNCTION gate_sm_classification_fn();
DROP TRIGGER IF EXISTS trg_gate ON report_instance;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON report_instance FOR EACH ROW EXECUTE FUNCTION gate_report_instance_fn();
