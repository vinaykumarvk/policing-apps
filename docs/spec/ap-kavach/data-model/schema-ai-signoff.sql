-- AP KAVACH data model — universal AI sign-off gate (FR-012, BR-G6)
-- Shipped by packages/ai-signoff as migration 001, applied to EACH app database:
-- kavach, dopams, forensic, social_media (AC-012-6). Same DDL everywhere.
-- Apply order per app: (1) app's own migrations, (2) this file, (3) schema-ai-signoff-links.sql
-- (dopams/forensic/social_media) or schema-kavach-post-signoff.sql (kavach).
-- The acting application user is passed as a transaction-local GUC: SET LOCAL app.user_id = '<user>'.

CREATE EXTENSION IF NOT EXISTS ltree;

-- ─────────── Output types ───────────
CREATE TABLE IF NOT EXISTS ai_output_type (
  output_type      text        PRIMARY KEY,
  adverse_capable  boolean     NOT NULL,
  informational    boolean     NOT NULL DEFAULT false,
  is_protected     boolean     NOT NULL DEFAULT false,          -- AC-012-1 types: flags can never change
  requires_expiry  boolean     NOT NULL DEFAULT false,          -- AC-012-5: outputs of this type must carry expires_at
  min_rank_level   smallint    NOT NULL CHECK (min_rank_level BETWEEN 1 AND 7),
  CONSTRAINT ai_output_type_no_adverse_exemption CHECK (NOT (adverse_capable AND informational)),
  CONSTRAINT ai_output_type_protected_is_adverse CHECK (NOT is_protected OR (adverse_capable AND NOT informational)),
  -- The AC-012-1 names can only ever exist as protected adverse types (blocks rename-and-recreate).
  CONSTRAINT ai_output_type_reserved_names CHECK (
    output_type NOT IN ('RISK_FLAG','SUSPECT_LINK','PATROL_RECOMMENDATION','LEGAL_SECTION_SUGGESTION','DRAFTED_DOCUMENT','ESCALATION')
    OR is_protected)
);
INSERT INTO ai_output_type (output_type, adverse_capable, informational, is_protected, requires_expiry, min_rank_level) VALUES
  ('RISK_FLAG',                true,  false, true,  false, 3),
  ('SUSPECT_LINK',             true,  false, true,  false, 3),
  ('PATROL_RECOMMENDATION',    true,  false, true,  true,  4),
  ('LEGAL_SECTION_SUGGESTION', true,  false, true,  false, 2),
  ('DRAFTED_DOCUMENT',         true,  false, true,  false, 2),
  ('ESCALATION',               true,  false, true,  false, 3),
  ('TREND_SUMMARY',            false, true,  false, false, 1),
  ('TRANSLATION',              false, true,  false, false, 1)
ON CONFLICT (output_type) DO NOTHING;

-- AC-012-4: a protected (adverse) type cannot be unprotected, re-flagged or deleted.
CREATE OR REPLACE FUNCTION ai_output_type_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.is_protected THEN
    IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'AI_OUTPUT_TYPE_PROTECTED' USING ERRCODE = 'P0001'; END IF;
    IF NEW.output_type IS DISTINCT FROM OLD.output_type
       OR NEW.is_protected IS DISTINCT FROM OLD.is_protected
       OR NEW.requires_expiry IS DISTINCT FROM OLD.requires_expiry
       OR NEW.adverse_capable IS DISTINCT FROM OLD.adverse_capable
       OR NEW.informational IS DISTINCT FROM OLD.informational
       OR NEW.min_rank_level < OLD.min_rank_level THEN
      RAISE EXCEPTION 'AI_OUTPUT_TYPE_PROTECTED' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS trg_ai_output_type_guard ON ai_output_type;
CREATE TRIGGER trg_ai_output_type_guard BEFORE UPDATE OR DELETE ON ai_output_type
  FOR EACH ROW EXECUTE FUNCTION ai_output_type_guard_fn();

CREATE TABLE IF NOT EXISTS ai_output_type_audit (            -- AC-012-4: every change audited
  audit_id         bigserial   PRIMARY KEY,
  output_type      text        NOT NULL,
  old_row          jsonb,
  new_row          jsonb,
  app_user_id      text,                                          -- acting officer (GUC app.user_id)
  db_role          text        NOT NULL DEFAULT current_user,
  changed_at       timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION ai_output_type_audit_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO ai_output_type_audit (output_type, old_row, new_row, app_user_id)
  VALUES (COALESCE(NEW.output_type, OLD.output_type),
          CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END,
          NULLIF(current_setting('app.user_id', true), ''));
  RETURN COALESCE(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS trg_ai_output_type_audit ON ai_output_type;
CREATE TRIGGER trg_ai_output_type_audit AFTER INSERT OR UPDATE OR DELETE ON ai_output_type
  FOR EACH ROW EXECUTE FUNCTION ai_output_type_audit_fn();

-- ─────────── Outputs ───────────
CREATE TABLE IF NOT EXISTS ai_output (
  output_id        uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  app              text        NOT NULL CHECK (app IN ('kavach','dopams','forensic','social-media')),
  output_type      text        NOT NULL REFERENCES ai_output_type,
  subject_ref      text,
  node_path        ltree       NOT NULL,
  payload          jsonb       NOT NULL,
  explanation      jsonb       NOT NULL DEFAULT '{}',
  sources          jsonb       NOT NULL DEFAULT '[]',
  model_ref        text        NOT NULL,
  requested_by     text        NOT NULL,
  status           varchar(16) NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (status IN
                     ('PENDING_REVIEW','SIGNED_CONCUR','SIGNED_MODIFIED','REJECTED','EXPIRED','INFORMATIONAL')),
  expires_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_ai_output_pending ON ai_output (status, created_at) WHERE status = 'PENDING_REVIEW';
CREATE INDEX IF NOT EXISTS ix_ai_output_path ON ai_output USING gist (node_path);

CREATE OR REPLACE FUNCTION ai_output_insert_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t ai_output_type;
BEGIN
  SELECT * INTO t FROM ai_output_type WHERE output_type = NEW.output_type;
  IF t.requires_expiry AND NEW.expires_at IS NULL THEN RAISE EXCEPTION 'AI_OUTPUT_EXPIRY_REQUIRED' USING ERRCODE = 'P0001'; END IF;
  NEW.requested_by := lower(btrim(NEW.requested_by));
  NEW.status := CASE WHEN t.informational THEN 'INFORMATIONAL' ELSE 'PENDING_REVIEW' END;  -- client value ignored
  NEW.created_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_ai_output_insert ON ai_output;
CREATE TRIGGER trg_ai_output_insert BEFORE INSERT ON ai_output FOR EACH ROW EXECUTE FUNCTION ai_output_insert_fn();

-- AC-012-3: no status change without a matching sign-off; content frozen; no deletes.
CREATE OR REPLACE FUNCTION ai_output_update_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s record; expected text;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'AI_OUTPUT_IMMUTABLE' USING ERRCODE = 'P0001'; END IF;
  IF (NEW.output_id, NEW.app, NEW.output_type, NEW.subject_ref, NEW.node_path, NEW.payload, NEW.explanation,
      NEW.sources, NEW.model_ref, NEW.requested_by, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM
     (OLD.output_id, OLD.app, OLD.output_type, OLD.subject_ref, OLD.node_path, OLD.payload, OLD.explanation,
      OLD.sources, OLD.model_ref, OLD.requested_by, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'AI_OUTPUT_IMMUTABLE' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF OLD.status <> 'PENDING_REVIEW' THEN RAISE EXCEPTION 'AI_OUTPUT_STATUS_FINAL' USING ERRCODE = 'P0001'; END IF;
  IF NEW.status = 'EXPIRED' THEN
    IF OLD.expires_at IS NULL OR OLD.expires_at > now() THEN RAISE EXCEPTION 'AI_OUTPUT_NOT_EXPIRED' USING ERRCODE = 'P0001'; END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO s FROM ai_signoff WHERE output_id = OLD.output_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'AI_OUTPUT_NO_SIGNOFF' USING ERRCODE = 'P0001'; END IF;
  expected := CASE s.decision WHEN 'CONCUR' THEN 'SIGNED_CONCUR' WHEN 'MODIFY' THEN 'SIGNED_MODIFIED' ELSE 'REJECTED' END;
  IF NEW.status <> expected THEN RAISE EXCEPTION 'AI_OUTPUT_STATUS_MISMATCH' USING ERRCODE = 'P0001'; END IF;
  RETURN NEW;
END $$;

-- ─────────── Sign-offs ───────────
CREATE TABLE IF NOT EXISTS ai_signoff (
  signoff_id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  output_id          uuid        NOT NULL UNIQUE REFERENCES ai_output,
  signer_user_id     text        NOT NULL,
  signer_rank        text        NOT NULL,
  signer_rank_level  smallint    NOT NULL CHECK (signer_rank_level BETWEEN 1 AND 7),
  signer_designation text        NOT NULL,
  signer_node_path   ltree       NOT NULL,
  decision           varchar(8)  NOT NULL CHECK (decision IN ('CONCUR','MODIFY','REJECT')),
  modified_payload   jsonb,
  basis              text        NOT NULL CHECK (length(btrim(basis)) >= 20 AND basis ~ '[^[:space:][:punct:][:digit:]]{3,}.*[[:space:]].*[^[:space:][:punct:][:digit:]]{3,}'),
  signed_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_signoff_modify_needs_payload CHECK (decision <> 'MODIFY' OR modified_payload IS NOT NULL),
  CONSTRAINT ai_signoff_id_output_uq UNIQUE (signoff_id, output_id)   -- target for composite FKs
);
CREATE INDEX IF NOT EXISTS ix_ai_signoff_signer ON ai_signoff (signer_user_id);

DROP TRIGGER IF EXISTS trg_ai_output_update_guard ON ai_output;
CREATE TRIGGER trg_ai_output_update_guard BEFORE UPDATE OR DELETE ON ai_output
  FOR EACH ROW EXECUTE FUNCTION ai_output_update_guard_fn();

-- BEFORE INSERT: validate (AC-012-3, AC-012-5) and pin the server timestamp.
-- Rank and node are supplied by the API from the signer's active platform posting, never from the request
-- body (LLD FR-012); the DB re-checks them against the output.
CREATE OR REPLACE FUNCTION ai_signoff_validate_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o ai_output; t ai_output_type;
BEGIN
  SELECT * INTO o FROM ai_output WHERE output_id = NEW.output_id FOR UPDATE;
  SELECT * INTO t FROM ai_output_type WHERE output_type = o.output_type;
  IF o.status <> 'PENDING_REVIEW' THEN RAISE EXCEPTION 'AI_SIGNOFF_NOT_PENDING' USING ERRCODE = 'P0001'; END IF;
  IF o.expires_at IS NOT NULL AND o.expires_at <= now() THEN RAISE EXCEPTION 'AI_SIGNOFF_EXPIRED' USING ERRCODE = 'P0001'; END IF;
  NEW.signer_user_id := lower(btrim(NEW.signer_user_id));       -- user ids are compared normalised
  IF NEW.signer_user_id = o.requested_by THEN RAISE EXCEPTION 'AI_SIGNOFF_SELF' USING ERRCODE = 'P0001'; END IF;
  IF NOT (o.node_path <@ NEW.signer_node_path) THEN RAISE EXCEPTION 'AI_SIGNOFF_OUT_OF_SCOPE' USING ERRCODE = 'P0001'; END IF;
  IF NEW.signer_rank_level < t.min_rank_level THEN RAISE EXCEPTION 'AI_SIGNOFF_RANK' USING ERRCODE = 'P0001'; END IF;
  NEW.signed_at := now();                                         -- client value ignored: no backdating
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_ai_signoff_insert ON ai_signoff;
DROP TRIGGER IF EXISTS trg_ai_signoff_validate ON ai_signoff;
CREATE TRIGGER trg_ai_signoff_validate BEFORE INSERT ON ai_signoff FOR EACH ROW EXECUTE FUNCTION ai_signoff_validate_fn();

-- AFTER INSERT: the sign-off row now exists, so the ai_output guard can verify the transition.
CREATE OR REPLACE FUNCTION ai_signoff_apply_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ai_output
     SET status = CASE NEW.decision WHEN 'CONCUR' THEN 'SIGNED_CONCUR' WHEN 'MODIFY' THEN 'SIGNED_MODIFIED' ELSE 'REJECTED' END
   WHERE output_id = NEW.output_id;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_ai_signoff_apply ON ai_signoff;
CREATE TRIGGER trg_ai_signoff_apply AFTER INSERT ON ai_signoff FOR EACH ROW EXECUTE FUNCTION ai_signoff_apply_fn();

CREATE OR REPLACE FUNCTION ai_signoff_immutable_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'AI_SIGNOFF_IMMUTABLE' USING ERRCODE = 'P0001'; END $$;
DROP TRIGGER IF EXISTS trg_ai_signoff_immutable ON ai_signoff;
CREATE TRIGGER trg_ai_signoff_immutable BEFORE UPDATE OR DELETE ON ai_signoff
  FOR EACH ROW EXECUTE FUNCTION ai_signoff_immutable_fn();

-- Expiry sweep (AC-012-5): called by each app's scheduler; returns the number of outputs expired.
CREATE OR REPLACE FUNCTION ai_output_expire_due() RETURNS integer LANGUAGE sql AS $$
  WITH e AS (
    UPDATE ai_output SET status = 'EXPIRED'
     WHERE status = 'PENDING_REVIEW' AND expires_at IS NOT NULL AND expires_at <= now()
    RETURNING 1)
  SELECT count(*)::int FROM e
$$;

-- Downstream use: status AND a matching non-reject sign-off (defence in depth beyond the status guard).
CREATE OR REPLACE FUNCTION ai_output_is_usable(p_output_id uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE
           WHEN o.status = 'INFORMATIONAL' THEN true
           WHEN o.status IN ('SIGNED_CONCUR','SIGNED_MODIFIED') THEN EXISTS (
             SELECT 1 FROM ai_signoff s WHERE s.output_id = o.output_id AND s.decision IN ('CONCUR','MODIFY'))
           ELSE false
         END
    FROM ai_output o WHERE o.output_id = p_output_id
$$;

-- TRUNCATE bypasses row triggers: block it on every gate table (Gate B attempt 2 F-006).
CREATE OR REPLACE FUNCTION ai_gate_no_truncate_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'AI_GATE_NO_TRUNCATE: %', TG_TABLE_NAME USING ERRCODE = 'P0001'; END $$;
DROP TRIGGER IF EXISTS trg_no_truncate ON ai_output_type;
CREATE TRIGGER trg_no_truncate BEFORE TRUNCATE ON ai_output_type FOR EACH STATEMENT EXECUTE FUNCTION ai_gate_no_truncate_fn();
DROP TRIGGER IF EXISTS trg_no_truncate ON ai_output;
CREATE TRIGGER trg_no_truncate BEFORE TRUNCATE ON ai_output FOR EACH STATEMENT EXECUTE FUNCTION ai_gate_no_truncate_fn();
DROP TRIGGER IF EXISTS trg_no_truncate ON ai_signoff;
CREATE TRIGGER trg_no_truncate BEFORE TRUNCATE ON ai_signoff FOR EACH STATEMENT EXECUTE FUNCTION ai_gate_no_truncate_fn();
DROP TRIGGER IF EXISTS trg_no_truncate ON ai_output_type_audit;
CREATE TRIGGER trg_no_truncate BEFORE TRUNCATE ON ai_output_type_audit FOR EACH STATEMENT EXECUTE FUNCTION ai_gate_no_truncate_fn();

-- Used by legacy-table triggers (schema-ai-signoff-links.sql): an action that depends on an AI output
-- requires a linked, usable output of an allowed type.
CREATE OR REPLACE FUNCTION ai_gate_require(p_output_id uuid, p_types text[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text;
BEGIN
  IF p_output_id IS NULL THEN RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: no linked AI output' USING ERRCODE = 'P0001'; END IF;
  SELECT output_type INTO t FROM ai_output WHERE output_id = p_output_id;
  IF t IS NULL OR NOT (t = ANY (p_types)) THEN RAISE EXCEPTION 'AI_GATE_TYPE_MISMATCH' USING ERRCODE = 'P0001'; END IF;
  IF NOT ai_output_is_usable(p_output_id) THEN RAISE EXCEPTION 'AI_GATE_SIGNOFF_REQUIRED: output not signed' USING ERRCODE = 'P0001'; END IF;
END $$;

-- AC-012-4: the output-type audit trail is append-only (Gate B attempt 3 F-005).
CREATE OR REPLACE FUNCTION ai_output_type_audit_append_only_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'AUDIT_APPEND_ONLY' USING ERRCODE = 'P0001'; END $$;
DROP TRIGGER IF EXISTS trg_audit_append_only ON ai_output_type_audit;
CREATE TRIGGER trg_audit_append_only BEFORE UPDATE OR DELETE ON ai_output_type_audit
  FOR EACH ROW EXECUTE FUNCTION ai_output_type_audit_append_only_fn();
