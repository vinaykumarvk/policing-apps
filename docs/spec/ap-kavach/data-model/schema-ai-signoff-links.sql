-- AP KAVACH data model — link existing AI-output / approval tables to the sign-off gate (AC-012-6, CAV-B08)
-- Apply AFTER schema-ai-signoff.sql, per database (shipped as packages/ai-signoff migration 002):
-- the "common" section goes to dopams, forensic and social_media; then that database's own section.
-- Live review-state CHECKs are NOT changed (superset rule); every statement is additive and idempotent.
-- Design and per-table rules: DATA_MODEL.md §11 and docs/spec/ap-kavach/lld/FR-012-legacy-enforcement.md.
--
-- Rules enforced on every gated table (CAV-B08):
--   R1 one signed output approves exactly one row: the output's subject_ref must be '<table>:<pk>' of the row
--      it is linked to (checked whenever the link is set and again at approval), the link column is unique per
--      table, and every approval event consumes the output in ai_output_use (one output = one approval event;
--      re-use is allowed only for the same row inside the same transaction, so a two-statement approve works).
--   R2 the output's node_path must cover the row's unit (organization_unit.hierarchy_path); when the unit is
--      unknown or unmapped, the output must sit at the state node (nlevel = 1), i.e. needs a state-level signer.
--   R3 origin markers are one-way: once a row is AI-originated it stays so (AUTO/RULE_ENGINE/NULL -> MANUAL,
--      SYSTEM/LLM/NULL -> human, ai_assisted true -> false are rejected); a linked row is AI by definition.
--   R4 every column that represents approval is watched (state, flags and approver/approval stamps); an approval
--      event = row becomes approved, or an approval stamp is re-set on an approved row.
--   R5 while a row is approved its link cannot be cleared or swapped, except in the statement that is itself a
--      new, gated approval event (a fresh approval stamp / further escalation step). A swap in that statement is
--      always fully checked against the NEW output: signed (usable), subject-matching, unit-covering, unconsumed —
--      even when the row is not AI-sourced (Gate C att. 3 F-002: re-approval after forensic NEW_VERSION_PUB).
--   Rejections / false-positive marking are not gated (not adverse; a REJECT sign-off never makes an output usable).

-- ═════════════ common (dopams, forensic, social_media) ═════════════

-- One row per approval event: an output can be consumed once (R1). Append-only.
CREATE TABLE IF NOT EXISTS ai_output_use (
  output_id    uuid        PRIMARY KEY,
  subject_ref  text        NOT NULL,
  used_in_txn  xid8        NOT NULL DEFAULT pg_current_xact_id(),
  used_at      timestamptz NOT NULL DEFAULT now(),
  db_role      text        NOT NULL DEFAULT session_user,
  app_user_id  text        DEFAULT NULLIF(current_setting('app.user_id', true), '')
);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_output_use_output_fkey') THEN
    ALTER TABLE ai_output_use ADD CONSTRAINT ai_output_use_output_fkey FOREIGN KEY (output_id) REFERENCES ai_output (output_id);
  END IF;
END $$;
CREATE OR REPLACE FUNCTION ai_output_use_append_only_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'AI_GATE_USE_APPEND_ONLY' USING ERRCODE = 'P0001'; END $$;
DROP TRIGGER IF EXISTS trg_ai_output_use_append_only ON ai_output_use;
CREATE TRIGGER trg_ai_output_use_append_only BEFORE UPDATE OR DELETE ON ai_output_use
  FOR EACH ROW EXECUTE FUNCTION ai_output_use_append_only_fn();
DROP TRIGGER IF EXISTS trg_no_truncate ON ai_output_use;
CREATE TRIGGER trg_no_truncate BEFORE TRUNCATE ON ai_output_use FOR EACH STATEMENT EXECUTE FUNCTION ai_gate_no_truncate_fn();

-- Unit of a legacy row -> hierarchy path (NULL when unknown or not yet mapped, R2).
CREATE OR REPLACE FUNCTION ai_gate_unit_path(p_unit_id uuid) RETURNS ltree LANGUAGE sql STABLE AS $$
  SELECT hierarchy_path FROM organization_unit WHERE unit_id = p_unit_id
$$;

-- Shared enforcement (R1-R5). SECURITY DEFINER: runtime roles need no privilege on ai_output_use, so they can
-- neither forge nor pre-burn consumption rows; owned by the migration role (DATA_MODEL §3.2).
CREATE OR REPLACE FUNCTION ai_gate_enforce(
  p_op text, p_subject_ref text, p_types text[],
  p_old_link uuid, p_new_link uuid,
  p_old_ai boolean, p_new_ai boolean,
  p_old_approved boolean, p_event boolean,
  p_unit_paths ltree[]
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o ai_output; u ai_output_use; link_changed boolean;
BEGIN
  -- Only callable from a gate trigger: runtime roles hold EXECUTE (via ai_signoff_runtime) because trg_gate functions
  -- PERFORM this function as the caller, but a direct call could pre-burn an output in ai_output_use.
  IF pg_trigger_depth() = 0 THEN
    RAISE EXCEPTION 'AI_GATE_USE_APPEND_ONLY: ai_gate_enforce runs only from gate triggers' USING ERRCODE = 'P0001';
  END IF;
  link_changed := p_op = 'INSERT' OR p_old_link IS DISTINCT FROM p_new_link;
  -- R3 origin is one-way
  IF p_op = 'UPDATE' AND p_old_ai AND NOT p_new_ai THEN
    RAISE EXCEPTION 'AI_GATE_ORIGIN_ONE_WAY: % cannot be relabelled as officer-originated', p_subject_ref USING ERRCODE = 'P0001';
  END IF;
  -- R5 link frozen while approved
  IF p_op = 'UPDATE' AND p_old_link IS DISTINCT FROM p_new_link AND p_old_approved AND NOT p_event THEN
    RAISE EXCEPTION 'AI_GATE_LINK_FROZEN: % is approved; its AI output link cannot be cleared or swapped', p_subject_ref USING ERRCODE = 'P0001';
  END IF;
  -- R1 binding whenever a link is set
  IF p_new_link IS NOT NULL AND (link_changed OR p_event) THEN
    SELECT * INTO o FROM ai_output WHERE output_id = p_new_link;
    IF NOT FOUND OR NOT (o.output_type = ANY (p_types)) THEN
      RAISE EXCEPTION 'AI_GATE_TYPE_MISMATCH: % needs one of %', p_subject_ref, p_types USING ERRCODE = 'P0001';
    END IF;
    IF o.subject_ref IS DISTINCT FROM p_subject_ref THEN
      RAISE EXCEPTION 'AI_GATE_SUBJECT_MISMATCH: output % is for %, not %', o.output_id, coalesce(o.subject_ref, '<none>'), p_subject_ref USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF NOT (p_event AND (p_new_ai OR (p_op = 'UPDATE' AND p_old_link IS DISTINCT FROM p_new_link AND p_old_approved))) THEN
    RETURN;
  END IF;
  -- approval event on an AI-originated row, or a link swap carried by a re-approval (R5)
  IF p_new_link IS NULL THEN
    RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: no linked AI output for %', p_subject_ref USING ERRCODE = 'P0001';
  END IF;
  -- R2 unit binding
  IF cardinality(p_unit_paths) = 0 OR array_position(p_unit_paths, NULL) IS NOT NULL THEN
    IF nlevel(o.node_path) <> 1 THEN
      RAISE EXCEPTION 'AI_GATE_UNIT_MISMATCH: % has no mapped unit; output must be at the state node', p_subject_ref USING ERRCODE = 'P0001';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM unnest(p_unit_paths) up WHERE NOT (up <@ o.node_path)) THEN
    RAISE EXCEPTION 'AI_GATE_UNIT_MISMATCH: output node % does not cover the unit of %', o.node_path, p_subject_ref USING ERRCODE = 'P0001';
  END IF;
  IF NOT ai_output_is_usable(o.output_id) THEN
    RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: output % not signed (concur/modify)', o.output_id USING ERRCODE = 'P0001';
  END IF;
  -- R1 consumption: one output = one approval event (same row + same transaction tolerated)
  INSERT INTO ai_output_use (output_id, subject_ref) VALUES (o.output_id, p_subject_ref)
  ON CONFLICT (output_id) DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO u FROM ai_output_use WHERE output_id = o.output_id;
    IF u.subject_ref IS DISTINCT FROM p_subject_ref OR u.used_in_txn IS DISTINCT FROM pg_current_xact_id() THEN
      RAISE EXCEPTION 'AI_GATE_OUTPUT_CONSUMED: output % already approved an action (%)', o.output_id, u.subject_ref USING ERRCODE = 'P0001';
    END IF;
  END IF;
END $$;
REVOKE ALL ON FUNCTION ai_gate_enforce(text, text, text[], uuid, uuid, boolean, boolean, boolean, boolean, ltree[]) FROM PUBLIC;
REVOKE ALL ON ai_output_use FROM PUBLIC;

-- Escalation of an alert (dopams.alert, social_media.sm_alert): type ESCALATION. Approval event = entry into an
-- ESCALATED* state, or a further escalation step while escalated (unit moved up, or escalation_level raised with no
-- approval pending). Origin (CAV-C03a): an escalation is AI-sourced unless escalation_source is 'SLA' or 'OFFICER'
-- (NULL counts as AI; dopams.alert has no such column, so it is always AI). Only AI-sourced escalations are gated.
-- R3 one-way: while an escalation is open (pending approval or ESCALATED*), an AI-sourced escalation cannot be
-- relabelled SLA/OFFICER (incl. NULL -> SLA/OFFICER). When no escalation is open, the next request states its source.
-- Optional columns are read through to_jsonb so one function serves both tables.
CREATE OR REPLACE FUNCTION gate_alert_escalation_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n jsonb := to_jsonb(NEW); o jsonb; old_appr boolean := false; new_appr boolean; ev boolean;
        old_ai boolean := false; new_ai boolean;
BEGIN
  new_appr := NEW.state_id LIKE 'ESCALATED%';
  new_ai := coalesce(n->>'escalation_source', 'AI') = 'AI';
  IF TG_OP = 'UPDATE' THEN
    o := to_jsonb(OLD);
    old_appr := OLD.state_id LIKE 'ESCALATED%';
    old_ai := (old_appr OR (o->>'pending_approval') = 'true') AND coalesce(o->>'escalation_source', 'AI') = 'AI';
    ev := new_appr AND (NOT old_appr
            OR NEW.unit_id IS DISTINCT FROM OLD.unit_id
            OR (COALESCE((n->>'escalation_level')::int, 0) > COALESCE((o->>'escalation_level')::int, 0)
                AND (n->>'pending_approval') IS DISTINCT FROM 'true'));
  ELSE
    ev := new_appr;
  END IF;
  PERFORM ai_gate_enforce(TG_OP, TG_TABLE_NAME || ':' || NEW.alert_id, ARRAY['ESCALATION'],
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_output_id END, NEW.ai_output_id,
    old_ai, new_ai, old_appr, ev, ARRAY[ai_gate_unit_path(NEW.unit_id)]);
  RETURN NEW;
END $$;

-- ═════════════ dopams ═════════════
ALTER TABLE escalation_request    ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE legal_mapping         ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE classification_result ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE unocross_draft        ADD COLUMN IF NOT EXISTS ai_output_id uuid;
ALTER TABLE alert                 ADD COLUMN IF NOT EXISTS ai_output_id uuid;   -- real escalation path (gap analysis X-05)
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
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_alert_ai_output') THEN
    ALTER TABLE alert ADD CONSTRAINT fk_alert_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS ux_escalation_request_ai_output    ON escalation_request (ai_output_id)    WHERE ai_output_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_legal_mapping_ai_output         ON legal_mapping (ai_output_id)         WHERE ai_output_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_classification_result_ai_output ON classification_result (ai_output_id) WHERE ai_output_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_unocross_draft_ai_output        ON unocross_draft (ai_output_id)        WHERE ai_output_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_alert_ai_output                 ON alert (ai_output_id)                 WHERE ai_output_id IS NOT NULL;

-- Polymorphic entity (legal_mapping / classification_result.entity_type) -> owning unit.
-- Entity names as resolved by apps/dopams-api/src/services/entity-resolver.ts.
CREATE OR REPLACE FUNCTION ai_gate_entity_unit(p_type text, p_id uuid) RETURNS uuid LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF p_type IN ('dopams_alert','alert','alerts') THEN RETURN (SELECT unit_id FROM alert WHERE alert_id = p_id);
  ELSIF p_type IN ('dopams_lead','lead','leads') THEN RETURN (SELECT unit_id FROM lead WHERE lead_id = p_id);
  ELSIF p_type IN ('dopams_case','case','cases') THEN RETURN (SELECT unit_id FROM dopams_case WHERE case_id = p_id);
  ELSIF p_type IN ('dopams_subject','subject','subjects','profile','profiles') THEN
    RETURN (SELECT unit_id FROM subject_profile WHERE subject_id = p_id);
  END IF;
  RETURN NULL;
END $$;

-- legal_mapping (LEGAL_SECTION_SUGGESTION). AI unless mapping_source = 'MANUAL' (NULL, AUTO, RULE_ENGINE = AI;
-- RULE_ENGINE admitted by the widened CHECK in schema-amendments.sql, CAV-C03b).
-- Approved = confirmed OR reviewer_status = 'APPROVED'; approval stamps confirmed_by, confirmed_at.
CREATE OR REPLACE FUNCTION gate_dopams_legal_mapping_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_ai boolean := false; old_appr boolean := false; new_appr boolean; ev boolean;
BEGIN
  new_appr := NEW.confirmed IS TRUE OR NEW.reviewer_status = 'APPROVED';
  IF TG_OP = 'UPDATE' THEN
    old_ai   := OLD.mapping_source IS DISTINCT FROM 'MANUAL' OR OLD.ai_output_id IS NOT NULL;
    old_appr := OLD.confirmed IS TRUE OR OLD.reviewer_status = 'APPROVED';
    ev := new_appr AND (NOT old_appr
            OR (NEW.confirmed_by IS NOT NULL AND NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by)
            OR (NEW.confirmed_at IS NOT NULL AND NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at));
  ELSE
    ev := new_appr;
  END IF;
  PERFORM ai_gate_enforce(TG_OP, 'legal_mapping:' || NEW.mapping_id, ARRAY['LEGAL_SECTION_SUGGESTION'],
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_output_id END, NEW.ai_output_id,
    old_ai, NEW.mapping_source IS DISTINCT FROM 'MANUAL' OR NEW.ai_output_id IS NOT NULL,
    old_appr, ev, ARRAY[ai_gate_unit_path(ai_gate_entity_unit(NEW.entity_type, NEW.entity_id))]);
  RETURN NEW;
END $$;

-- unocross_draft (DRAFTED_DOCUMENT, system-generated from a template: always AI-originated).
-- Approved = state APPROVED OR approved_by/approved_at set. Units = every linked subject's unit.
CREATE OR REPLACE FUNCTION gate_unocross_draft_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_appr boolean := false; new_appr boolean; ev boolean; units ltree[];
BEGIN
  new_appr := NEW.state_id = 'APPROVED' OR NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL;
  IF TG_OP = 'UPDATE' THEN
    old_appr := OLD.state_id = 'APPROVED' OR OLD.approved_by IS NOT NULL OR OLD.approved_at IS NOT NULL;
    ev := new_appr AND (NOT old_appr
            OR (NEW.state_id = 'APPROVED' AND OLD.state_id IS DISTINCT FROM 'APPROVED')      -- state entry (F-002)
            OR (NEW.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by)
            OR (NEW.approved_at IS NOT NULL AND NEW.approved_at IS DISTINCT FROM OLD.approved_at));
  ELSE
    ev := new_appr;
  END IF;
  IF ev THEN
    SELECT coalesce(array_agg(ai_gate_unit_path(sp.unit_id)), '{}') INTO units
      FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(NEW.linked_subjects) = 'array' THEN NEW.linked_subjects ELSE '[]' END) s(id)
      LEFT JOIN subject_profile sp ON sp.subject_id::text = s.id;
  END IF;
  PERFORM ai_gate_enforce(TG_OP, 'unocross_draft:' || NEW.draft_id, ARRAY['DRAFTED_DOCUMENT'],
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_output_id END, NEW.ai_output_id,
    true, true, old_appr, ev, coalesce(units, '{}'));
  RETURN NEW;
END $$;

-- escalation_request (ESCALATION). Not used by any code today (gap analysis X-05); gated so it cannot become
-- an ungated side door. Approved = status APPROVED.
CREATE OR REPLACE FUNCTION gate_escalation_request_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_appr boolean := false; new_appr boolean;
BEGIN
  new_appr := NEW.status = 'APPROVED';
  IF TG_OP = 'UPDATE' THEN old_appr := OLD.status = 'APPROVED'; END IF;
  PERFORM ai_gate_enforce(TG_OP, 'escalation_request:' || NEW.escalation_id, ARRAY['ESCALATION'],
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_output_id END, NEW.ai_output_id,
    true, true, old_appr, new_appr AND NOT old_appr,
    ARRAY[ai_gate_unit_path(coalesce(NEW.unit_id, (SELECT unit_id FROM alert WHERE alert_id = NEW.alert_id)))]);
  RETURN NEW;
END $$;

-- classification_result (RISK_FLAG). No approval/reliance state is written by any DOPAMS code path (only triage:
-- severity / priority_queue); the adverse actions it can feed are gated on alert and legal_mapping. Guarded for
-- origin (SYSTEM/NULL -> human is one-way) and link binding only; no approval event.
CREATE OR REPLACE FUNCTION gate_dopams_classification_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM ai_gate_enforce(TG_OP, 'classification_result:' || NEW.classification_id, ARRAY['RISK_FLAG'],
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_output_id END, NEW.ai_output_id,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.classified_by IS NULL OR OLD.classified_by = 'SYSTEM' OR OLD.ai_output_id IS NOT NULL ELSE false END,
    NEW.classified_by IS NULL OR NEW.classified_by = 'SYSTEM' OR NEW.ai_output_id IS NOT NULL,
    false, false, '{}');
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_gate ON escalation_request;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON escalation_request FOR EACH ROW EXECUTE FUNCTION gate_escalation_request_fn();
DROP TRIGGER IF EXISTS trg_gate ON legal_mapping;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON legal_mapping FOR EACH ROW EXECUTE FUNCTION gate_dopams_legal_mapping_fn();
DROP TRIGGER IF EXISTS trg_gate ON unocross_draft;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON unocross_draft FOR EACH ROW EXECUTE FUNCTION gate_unocross_draft_fn();
DROP TRIGGER IF EXISTS trg_gate ON classification_result;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON classification_result FOR EACH ROW EXECUTE FUNCTION gate_dopams_classification_fn();
DROP TRIGGER IF EXISTS trg_gate ON alert;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON alert FOR EACH ROW EXECUTE FUNCTION gate_alert_escalation_fn();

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
CREATE UNIQUE INDEX IF NOT EXISTS ux_legal_mapping_ai_output ON legal_mapping (ai_output_id) WHERE ai_output_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_ai_finding_ai_output    ON ai_finding (ai_output_id)    WHERE ai_output_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_report_ai_output        ON report (ai_output_id)        WHERE ai_output_id IS NOT NULL;
ALTER TABLE report ADD COLUMN IF NOT EXISTS ai_assisted boolean NOT NULL DEFAULT false;   -- set by the app when an LLM drafted any part

CREATE OR REPLACE FUNCTION ai_gate_case_unit(p_case_id uuid) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT unit_id FROM forensic_case WHERE case_id = p_case_id
$$;
CREATE OR REPLACE FUNCTION ai_gate_entity_unit(p_type text, p_id uuid) RETURNS uuid LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF p_type = 'forensic_case' THEN RETURN ai_gate_case_unit(p_id);
  ELSIF p_type = 'forensic_finding' THEN RETURN ai_gate_case_unit((SELECT case_id FROM ai_finding WHERE finding_id = p_id));
  END IF;
  RETURN NULL;
END $$;

-- legal_mapping (LEGAL_SECTION_SUGGESTION). AI unless mapping_source = 'MANUAL'.
-- Approved = confirmed OR state CONFIRMED OR approved_by set (both the /confirm and the /approve routes);
-- approval stamps confirmed_by, confirmed_at, approved_by, approved_at.
CREATE OR REPLACE FUNCTION gate_forensic_legal_mapping_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_ai boolean := false; old_appr boolean := false; new_appr boolean; ev boolean;
BEGIN
  new_appr := NEW.confirmed IS TRUE OR NEW.state_id = 'CONFIRMED' OR NEW.approved_by IS NOT NULL;
  IF TG_OP = 'UPDATE' THEN
    old_ai   := OLD.mapping_source IS DISTINCT FROM 'MANUAL' OR OLD.ai_output_id IS NOT NULL;
    old_appr := OLD.confirmed IS TRUE OR OLD.state_id = 'CONFIRMED' OR OLD.approved_by IS NOT NULL;
    ev := new_appr AND (NOT old_appr
            OR (NEW.state_id = 'CONFIRMED' AND OLD.state_id IS DISTINCT FROM 'CONFIRMED')     -- state entry (F-002)
            OR (NEW.confirmed_by IS NOT NULL AND NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by)
            OR (NEW.confirmed_at IS NOT NULL AND NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at)
            OR (NEW.approved_by  IS NOT NULL AND NEW.approved_by  IS DISTINCT FROM OLD.approved_by)
            OR (NEW.approved_at  IS NOT NULL AND NEW.approved_at  IS DISTINCT FROM OLD.approved_at));
  ELSE
    ev := new_appr;
  END IF;
  PERFORM ai_gate_enforce(TG_OP, 'legal_mapping:' || NEW.mapping_id, ARRAY['LEGAL_SECTION_SUGGESTION'],
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_output_id END, NEW.ai_output_id,
    old_ai, NEW.mapping_source IS DISTINCT FROM 'MANUAL' OR NEW.ai_output_id IS NOT NULL,
    old_appr, ev, ARRAY[ai_gate_unit_path(ai_gate_entity_unit(NEW.entity_type, NEW.entity_id))]);
  RETURN NEW;
END $$;

-- ai_finding (SUSPECT_LINK or RISK_FLAG). Always AI-originated: analysis_source defaults to 'MANUAL' and is never
-- written by code, so it is not trusted as an origin marker. Approved (adverse) = CONFIRMED or ESCALATED;
-- NEEDS_REVIEW and FALSE_POSITIVE are routing / rejection and are not gated.
CREATE OR REPLACE FUNCTION gate_ai_finding_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_appr boolean := false; new_appr boolean;
BEGIN
  new_appr := NEW.state_id IN ('CONFIRMED','ESCALATED');
  IF TG_OP = 'UPDATE' THEN old_appr := OLD.state_id IN ('CONFIRMED','ESCALATED'); END IF;
  PERFORM ai_gate_enforce(TG_OP, 'ai_finding:' || NEW.finding_id, ARRAY['SUSPECT_LINK','RISK_FLAG'],
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_output_id END, NEW.ai_output_id,
    true, true, old_appr, new_appr AND NOT old_appr, ARRAY[ai_gate_unit_path(ai_gate_case_unit(NEW.case_id))]);
  RETURN NEW;
END $$;

-- report (DRAFTED_DOCUMENT when ai_assisted). ai_assisted is derived from the link (a linked report is AI-assisted)
-- and one-way. Approved = state APPROVED/PUBLISHED or approved_by/approved_at/published_at set.
-- Approval event = first approval, entry into APPROVED/PUBLISHED from any other state, or an approved_by/approved_at
-- re-stamp. NEW_VERSION_PUB (PUBLISHED -> DRAFT) keeps the stamps, so the old link stays frozen; the new version is
-- re-approved by re-stamping approved_at and swapping ai_output_id to its fresh signed output in the SAME statement
-- (Gate C att. 3 F-002). published_at is not a stamp: PUBLISH of an approved version is not a new approval.
CREATE OR REPLACE FUNCTION gate_forensic_report_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_appr boolean := false; new_appr boolean; ev boolean;
BEGIN
  IF NEW.ai_output_id IS NOT NULL THEN NEW.ai_assisted := true; END IF;
  new_appr := NEW.state_id IN ('APPROVED','PUBLISHED') OR NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL OR NEW.published_at IS NOT NULL;
  IF TG_OP = 'UPDATE' THEN
    old_appr := OLD.state_id IN ('APPROVED','PUBLISHED') OR OLD.approved_by IS NOT NULL OR OLD.approved_at IS NOT NULL OR OLD.published_at IS NOT NULL;
    ev := new_appr AND (NOT old_appr
            OR (NEW.state_id IN ('APPROVED','PUBLISHED') AND (OLD.state_id IS NULL OR OLD.state_id NOT IN ('APPROVED','PUBLISHED')))   -- state entry
            OR (NEW.approved_by  IS NOT NULL AND NEW.approved_by  IS DISTINCT FROM OLD.approved_by)
            OR (NEW.approved_at  IS NOT NULL AND NEW.approved_at  IS DISTINCT FROM OLD.approved_at));
  ELSE
    ev := new_appr;
  END IF;
  PERFORM ai_gate_enforce(TG_OP, 'report:' || NEW.report_id, ARRAY['DRAFTED_DOCUMENT'],
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_output_id END, NEW.ai_output_id,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_assisted IS NOT FALSE OR OLD.ai_output_id IS NOT NULL ELSE false END,
    NEW.ai_assisted IS NOT FALSE,
    old_appr, ev, ARRAY[ai_gate_unit_path(ai_gate_case_unit(NEW.case_id))]);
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
ALTER TABLE sm_alert              ADD COLUMN IF NOT EXISTS ai_output_id uuid;   -- escalation approval path
-- CAV-C03(a): who sourced the current escalation. NULL = AI (legacy rows). One-way while open (gate_alert_escalation_fn).
ALTER TABLE sm_alert              ADD COLUMN IF NOT EXISTS escalation_source text;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sm_alert_escalation_source_check') THEN
    ALTER TABLE sm_alert ADD CONSTRAINT sm_alert_escalation_source_check CHECK (escalation_source IN ('AI','SLA','OFFICER'));
  END IF;
END $$;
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
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_sm_alert_ai_output') THEN
    ALTER TABLE sm_alert ADD CONSTRAINT fk_sm_alert_ai_output FOREIGN KEY (ai_output_id) REFERENCES ai_output (output_id);
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS ux_legal_mapping_ai_output         ON legal_mapping (ai_output_id)         WHERE ai_output_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_classification_result_ai_output ON classification_result (ai_output_id) WHERE ai_output_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_report_instance_ai_output       ON report_instance (ai_output_id)       WHERE ai_output_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_sm_alert_ai_output              ON sm_alert (ai_output_id)              WHERE ai_output_id IS NOT NULL;
ALTER TABLE report_instance ADD COLUMN IF NOT EXISTS ai_assisted boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION ai_gate_entity_unit(p_type text, p_id uuid) RETURNS uuid LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF p_type = 'sm_alert' THEN RETURN (SELECT unit_id FROM sm_alert WHERE alert_id = p_id);
  ELSIF p_type = 'sm_case' THEN RETURN (SELECT unit_id FROM case_record WHERE case_id = p_id);
  END IF;
  RETURN NULL;   -- content_item / actor: no unit -> state-level output required
END $$;

-- legal_mapping (LEGAL_SECTION_SUGGESTION). AI unless mapping_source = 'MANUAL'.
-- Approved = confirmed OR reviewer_status APPROVED; approval stamps confirmed_by, confirmed_at.
CREATE OR REPLACE FUNCTION gate_sm_legal_mapping_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_ai boolean := false; old_appr boolean := false; new_appr boolean; ev boolean;
BEGIN
  new_appr := NEW.confirmed IS TRUE OR NEW.reviewer_status = 'APPROVED';
  IF TG_OP = 'UPDATE' THEN
    old_ai   := OLD.mapping_source IS DISTINCT FROM 'MANUAL' OR OLD.ai_output_id IS NOT NULL;
    old_appr := OLD.confirmed IS TRUE OR OLD.reviewer_status = 'APPROVED';
    ev := new_appr AND (NOT old_appr
            OR (NEW.confirmed_by IS NOT NULL AND NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by)
            OR (NEW.confirmed_at IS NOT NULL AND NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at));
  ELSE
    ev := new_appr;
  END IF;
  PERFORM ai_gate_enforce(TG_OP, 'legal_mapping:' || NEW.mapping_id, ARRAY['LEGAL_SECTION_SUGGESTION'],
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_output_id END, NEW.ai_output_id,
    old_ai, NEW.mapping_source IS DISTINCT FROM 'MANUAL' OR NEW.ai_output_id IS NOT NULL,
    old_appr, ev, ARRAY[ai_gate_unit_path(ai_gate_entity_unit(NEW.entity_type, NEW.entity_id))]);
  RETURN NEW;
END $$;
-- classification_result (RISK_FLAG). AI when classified_by_llm is not false, or classified_by is NULL/'SYSTEM',
-- or the row is linked (one-way). Approved (relied on) = review_status REVIEWED.
CREATE OR REPLACE FUNCTION gate_sm_classification_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_appr boolean := false; new_appr boolean;
BEGIN
  new_appr := NEW.review_status = 'REVIEWED';
  IF TG_OP = 'UPDATE' THEN old_appr := OLD.review_status = 'REVIEWED'; END IF;
  PERFORM ai_gate_enforce(TG_OP, 'classification_result:' || NEW.classification_id, ARRAY['RISK_FLAG'],
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_output_id END, NEW.ai_output_id,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.classified_by_llm IS NOT FALSE OR OLD.classified_by IS NULL
                                  OR OLD.classified_by = 'SYSTEM' OR OLD.ai_output_id IS NOT NULL ELSE false END,
    NEW.classified_by_llm IS NOT FALSE OR NEW.classified_by IS NULL OR NEW.classified_by = 'SYSTEM' OR NEW.ai_output_id IS NOT NULL,
    old_appr, new_appr AND NOT old_appr, ARRAY[ai_gate_unit_path(ai_gate_entity_unit(NEW.entity_type, NEW.entity_id))]);
  RETURN NEW;
END $$;
-- report_instance (DRAFTED_DOCUMENT when ai_assisted; derived from the link, one-way).
-- Approved = state APPROVED/EXPORTED or approved_by/exported_at set; approval stamp approved_by
-- (exported_at is re-stamped on every export and is not an approval).
CREATE OR REPLACE FUNCTION gate_report_instance_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_appr boolean := false; new_appr boolean; ev boolean;
BEGIN
  IF NEW.ai_output_id IS NOT NULL THEN NEW.ai_assisted := true; END IF;
  new_appr := NEW.state_id IN ('APPROVED','EXPORTED') OR NEW.approved_by IS NOT NULL OR NEW.exported_at IS NOT NULL;
  IF TG_OP = 'UPDATE' THEN
    old_appr := OLD.state_id IN ('APPROVED','EXPORTED') OR OLD.approved_by IS NOT NULL OR OLD.exported_at IS NOT NULL;
    ev := new_appr AND (NOT old_appr
            OR (NEW.state_id IN ('APPROVED','EXPORTED') AND (OLD.state_id IS NULL OR OLD.state_id NOT IN ('APPROVED','EXPORTED')))   -- state entry
            OR (NEW.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by));
  ELSE
    ev := new_appr;
  END IF;
  PERFORM ai_gate_enforce(TG_OP, 'report_instance:' || NEW.report_id, ARRAY['DRAFTED_DOCUMENT'],
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_output_id END, NEW.ai_output_id,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ai_assisted IS NOT FALSE OR OLD.ai_output_id IS NOT NULL ELSE false END,
    NEW.ai_assisted IS NOT FALSE,
    old_appr, ev, ARRAY[ai_gate_unit_path(coalesce(NEW.unit_id, (SELECT unit_id FROM case_record WHERE case_id = NEW.case_id)))]);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_gate ON legal_mapping;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON legal_mapping FOR EACH ROW EXECUTE FUNCTION gate_sm_legal_mapping_fn();
DROP TRIGGER IF EXISTS trg_gate ON classification_result;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON classification_result FOR EACH ROW EXECUTE FUNCTION gate_sm_classification_fn();
DROP TRIGGER IF EXISTS trg_gate ON report_instance;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON report_instance FOR EACH ROW EXECUTE FUNCTION gate_report_instance_fn();
DROP TRIGGER IF EXISTS trg_gate ON sm_alert;
CREATE TRIGGER trg_gate BEFORE INSERT OR UPDATE ON sm_alert FOR EACH ROW EXECUTE FUNCTION gate_alert_escalation_fn();
