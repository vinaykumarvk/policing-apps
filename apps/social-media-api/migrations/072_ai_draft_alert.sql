-- AP KAVACH PPB-005 (amendment AM-PPB005; operator decision 2026-12-06 "Draft alert, needs sign-off").
--
-- An alert auto-created from an AI classification that is not REVIEWED (ingestion AUTO_ACCEPTED / NEEDS_REVIEW, or
-- POST /classify/content_item/:id) is an AI DRAFT: it exists so nothing is missed, but nobody can act on it until an
-- officer signs off the classification (classification_result → REVIEWED through signOffAndApply, the existing
-- sign-off path; registry handler `classification_result`). On sign-off the draft becomes a normal alert; on a REJECT
-- sign-off it is DISMISSED with the officer's basis as the reason. Alerts from REVIEWED classifications are not drafts.
--
-- Columns (sm_alert):
--   is_ai_draft                  true while the alert waits for the classification sign-off (and stays true on a
--                                rejected draft, which is closed for good)
--   source_classification_id     the classification_result the alert was created from (FK; frozen while draft)
--   ai_draft_resolution          NULL (pending) | SIGNED_OFF | REJECTED
--   ai_draft_resolved_at/_by     when / which local account resolved it (set by the sign-off transaction)
--   ai_draft_resolution_reason   REJECT basis (the dismissal reason)
--
-- Database enforcement (defence in depth behind the API refusals; refusals are P0001 'AI_GATE_SIGNOFF_REQUIRED: …',
-- mapped by SU-DB-ERROR-MAPPER to 409 AI_GATE_SIGNOFF_REQUIRED — no new error code):
--   sm_alert INSERT  a row linked to a classification that is not REVIEWED is forced to is_ai_draft = true.
--   sm_alert UPDATE  while is_ai_draft: state_id, assigned_to, pending_approval, escalation_level, escalation_source,
--                    approved_by, false_positive_by and source_classification_id are frozen; the only exits are
--                    (a) is_ai_draft → false when the linked classification is REVIEWED (resolution SIGNED_OFF), and
--                    (b) state_id → DISMISSED with resolution REJECTED when the classification's linked AI output is
--                    REJECTED (the REJECT sign-off committed in the same transaction). A REJECTED draft is final.
--   case_record.source_alert_id, alert_share.alert_id, platform_preservation_request.alert_id may not reference an
--   open draft (convert-to-case / share / platform request are actions on the alert).
--
-- Pre-existing alerts (safe default): every alert whose content item has a classification_result that is not REVIEWED
-- is linked to it; those still open (state not CONVERTED_TO_CASE / CLOSED_NO_ACTION / CLOSED_ACTIONED / FALSE_POSITIVE /
-- DISMISSED / CLOSED / RESOLVED) are marked draft and wait for sign-off. Alerts already closed are linked only (history
-- is not rewritten). Nothing is deleted; no state, assignment or escalation column of an existing row is changed.
-- Idempotent: ADD COLUMN IF NOT EXISTS, guarded constraints, CREATE OR REPLACE / DROP TRIGGER IF EXISTS, and backfill
-- UPDATEs that only touch rows not yet linked / not yet marked.

ALTER TABLE sm_alert ADD COLUMN IF NOT EXISTS is_ai_draft boolean NOT NULL DEFAULT false;
ALTER TABLE sm_alert ADD COLUMN IF NOT EXISTS source_classification_id uuid;
ALTER TABLE sm_alert ADD COLUMN IF NOT EXISTS ai_draft_resolution text;
ALTER TABLE sm_alert ADD COLUMN IF NOT EXISTS ai_draft_resolved_at timestamptz;
ALTER TABLE sm_alert ADD COLUMN IF NOT EXISTS ai_draft_resolved_by uuid;
ALTER TABLE sm_alert ADD COLUMN IF NOT EXISTS ai_draft_resolution_reason text;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_sm_alert_source_classification') THEN
    ALTER TABLE sm_alert ADD CONSTRAINT fk_sm_alert_source_classification
      FOREIGN KEY (source_classification_id) REFERENCES classification_result (classification_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_sm_alert_ai_draft_resolved_by') THEN
    ALTER TABLE sm_alert ADD CONSTRAINT fk_sm_alert_ai_draft_resolved_by
      FOREIGN KEY (ai_draft_resolved_by) REFERENCES user_account (user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sm_alert_ai_draft_resolution_check') THEN
    ALTER TABLE sm_alert ADD CONSTRAINT sm_alert_ai_draft_resolution_check
      CHECK (ai_draft_resolution IS NULL OR ai_draft_resolution IN ('SIGNED_OFF', 'REJECTED'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_sm_alert_source_classification ON sm_alert (source_classification_id) WHERE source_classification_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sm_alert_ai_draft_open ON sm_alert (created_at) WHERE is_ai_draft AND ai_draft_resolution IS NULL;

-- ─────────── sm_alert guard ───────────
CREATE OR REPLACE FUNCTION sm_alert_ai_draft_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rs text; out_status text; ref text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.source_classification_id IS NOT NULL THEN
      SELECT review_status INTO rs FROM classification_result WHERE classification_id = NEW.source_classification_id;
      IF rs IS DISTINCT FROM 'REVIEWED' THEN NEW.is_ai_draft := true; END IF;
    END IF;
    IF NEW.is_ai_draft THEN NEW.ai_draft_resolution := NULL; END IF;
    RETURN NEW;
  END IF;

  IF NOT OLD.is_ai_draft THEN RETURN NEW; END IF;   -- not a draft: legacy behaviour

  ref := 'sm_alert:' || OLD.alert_id || ' is an AI draft pending sign-off of classification_result:'
         || coalesce(OLD.source_classification_id::text, '<none>');

  IF NEW.source_classification_id IS DISTINCT FROM OLD.source_classification_id THEN
    RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: %', ref USING ERRCODE = 'P0001';
  END IF;

  IF OLD.ai_draft_resolution = 'REJECTED' THEN
    -- a rejected draft is closed for good
    IF NEW.is_ai_draft IS DISTINCT FROM OLD.is_ai_draft OR NEW.ai_draft_resolution IS DISTINCT FROM OLD.ai_draft_resolution
       OR NEW.state_id IS DISTINCT FROM OLD.state_id OR NEW.assigned_to IS DISTINCT FROM OLD.assigned_to
       OR NEW.pending_approval IS DISTINCT FROM OLD.pending_approval OR NEW.escalation_level IS DISTINCT FROM OLD.escalation_level
       OR NEW.escalation_source IS DISTINCT FROM OLD.escalation_source OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
       OR NEW.false_positive_by IS DISTINCT FROM OLD.false_positive_by THEN
      RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: sm_alert:% was an AI draft whose classification was rejected', OLD.alert_id USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT NEW.is_ai_draft THEN
    -- (a) promotion: only once the classification is signed off (REVIEWED)
    SELECT review_status INTO rs FROM classification_result WHERE classification_id = OLD.source_classification_id;
    IF rs IS DISTINCT FROM 'REVIEWED' THEN
      RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: %', ref USING ERRCODE = 'P0001';
    END IF;
    NEW.ai_draft_resolution := 'SIGNED_OFF';
    NEW.ai_draft_resolved_at := coalesce(NEW.ai_draft_resolved_at, now());
    -- the promoting statement itself may not act on the alert
    IF NEW.state_id IS DISTINCT FROM OLD.state_id OR NEW.assigned_to IS DISTINCT FROM OLD.assigned_to
       OR NEW.pending_approval IS DISTINCT FROM OLD.pending_approval OR NEW.escalation_level IS DISTINCT FROM OLD.escalation_level THEN
      RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: %', ref USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;

  -- still a draft
  IF NEW.state_id IS DISTINCT FROM OLD.state_id OR NEW.ai_draft_resolution IS DISTINCT FROM OLD.ai_draft_resolution THEN
    -- (b) dismissal: only to DISMISSED/REJECTED, only when the classification's AI output was REJECTED
    IF NEW.state_id <> 'DISMISSED' OR NEW.ai_draft_resolution IS DISTINCT FROM 'REJECTED' THEN
      RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: %', ref USING ERRCODE = 'P0001';
    END IF;
    SELECT o.status INTO out_status
      FROM classification_result c JOIN ai_output o ON o.output_id = c.ai_output_id
     WHERE c.classification_id = OLD.source_classification_id;
    IF out_status IS DISTINCT FROM 'REJECTED' THEN
      RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: %', ref USING ERRCODE = 'P0001';
    END IF;
    NEW.ai_draft_resolved_at := coalesce(NEW.ai_draft_resolved_at, now());
  END IF;
  IF NEW.assigned_to IS DISTINCT FROM OLD.assigned_to OR NEW.pending_approval IS DISTINCT FROM OLD.pending_approval
     OR NEW.escalation_level IS DISTINCT FROM OLD.escalation_level OR NEW.escalation_source IS DISTINCT FROM OLD.escalation_source
     OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.false_positive_by IS DISTINCT FROM OLD.false_positive_by THEN
    RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: %', ref USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_sm_alert_ai_draft ON sm_alert;
CREATE TRIGGER trg_sm_alert_ai_draft BEFORE INSERT OR UPDATE ON sm_alert FOR EACH ROW EXECUTE FUNCTION sm_alert_ai_draft_guard_fn();

-- ─────────── referencing tables: no action may point at an open draft ───────────
CREATE OR REPLACE FUNCTION sm_alert_ai_draft_ref_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE aid uuid; d boolean; res text;
BEGIN
  aid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  IF aid IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND aid IS NOT DISTINCT FROM (to_jsonb(OLD) ->> TG_ARGV[0])::uuid THEN RETURN NEW; END IF;
  SELECT is_ai_draft, ai_draft_resolution INTO d, res FROM sm_alert WHERE alert_id = aid;
  IF d IS TRUE THEN
    RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: sm_alert:% is an AI draft; % cannot reference it before sign-off', aid, TG_TABLE_NAME
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;

DO $$ BEGIN
  IF to_regclass('public.case_record') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_ai_draft_ref ON case_record;
    CREATE TRIGGER trg_ai_draft_ref BEFORE INSERT OR UPDATE OF source_alert_id ON case_record
      FOR EACH ROW EXECUTE FUNCTION sm_alert_ai_draft_ref_guard_fn('source_alert_id');
  END IF;
  IF to_regclass('public.alert_share') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_ai_draft_ref ON alert_share;
    CREATE TRIGGER trg_ai_draft_ref BEFORE INSERT OR UPDATE OF alert_id ON alert_share
      FOR EACH ROW EXECUTE FUNCTION sm_alert_ai_draft_ref_guard_fn('alert_id');
  END IF;
  IF to_regclass('public.platform_preservation_request') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_ai_draft_ref ON platform_preservation_request;
    CREATE TRIGGER trg_ai_draft_ref BEFORE INSERT OR UPDATE OF alert_id ON platform_preservation_request
      FOR EACH ROW EXECUTE FUNCTION sm_alert_ai_draft_ref_guard_fn('alert_id');
  END IF;
END $$;

-- ─────────── backfill of pre-existing alerts (safe default; see header) ───────────
-- 1. link every alert created from a content item's classification to that classification (not yet linked only)
UPDATE sm_alert a
   SET source_classification_id = c.classification_id
  FROM classification_result c
 WHERE a.source_classification_id IS NULL
   AND a.content_id IS NOT NULL
   AND c.entity_type = 'content_item' AND c.entity_id = a.content_id
   AND c.review_status IS DISTINCT FROM 'REVIEWED';

-- 2. open ones become drafts (rows never resolved and not already drafts only)
UPDATE sm_alert a
   SET is_ai_draft = true
  FROM classification_result c
 WHERE c.classification_id = a.source_classification_id
   AND a.is_ai_draft = false
   AND a.ai_draft_resolution IS NULL
   AND c.review_status IS DISTINCT FROM 'REVIEWED'
   AND a.state_id NOT IN ('CONVERTED_TO_CASE', 'CLOSED_NO_ACTION', 'CLOSED_ACTIONED', 'FALSE_POSITIVE', 'DISMISSED', 'CLOSED', 'RESOLVED');
