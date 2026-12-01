-- AP KAVACH data model — universal AI sign-off gate (FR-012, BR-G6)
-- Shipped by packages/ai-signoff as a migration applied to EACH app database:
-- kavach, dopams, forensic, social_media (AC-012-6). Same DDL everywhere.

CREATE EXTENSION IF NOT EXISTS ltree;

CREATE TABLE IF NOT EXISTS ai_output_type (
  output_type      text        PRIMARY KEY,
  adverse_capable  boolean     NOT NULL,
  informational    boolean     NOT NULL DEFAULT false,
  min_rank_level   smallint    NOT NULL,                        -- 1 = SHO … 7 = DGP (rank ladder in DATA_MODEL.md §3)
  -- AC-012-4: an adverse-action-capable type can never be marked informational.
  CONSTRAINT ai_output_type_no_adverse_exemption CHECK (NOT (adverse_capable AND informational))
);
INSERT INTO ai_output_type (output_type, adverse_capable, informational, min_rank_level) VALUES
  ('RISK_FLAG',                true,  false, 3),
  ('SUSPECT_LINK',             true,  false, 3),
  ('PATROL_RECOMMENDATION',    true,  false, 4),
  ('LEGAL_SECTION_SUGGESTION', true,  false, 2),
  ('DRAFTED_DOCUMENT',         true,  false, 2),
  ('ESCALATION',               true,  false, 3),
  ('TREND_SUMMARY',            false, true,  1),
  ('TRANSLATION',              false, true,  1)
ON CONFLICT (output_type) DO NOTHING;

CREATE TABLE IF NOT EXISTS ai_output_type_audit (            -- AC-012-4: every change audited
  audit_id         bigserial   PRIMARY KEY,
  output_type      text        NOT NULL,
  old_row          jsonb,
  new_row          jsonb,
  changed_by       text        NOT NULL DEFAULT current_user,
  changed_at       timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION ai_output_type_audit_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO ai_output_type_audit (output_type, old_row, new_row)
  VALUES (COALESCE(NEW.output_type, OLD.output_type),
          CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
  RETURN COALESCE(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS trg_ai_output_type_audit ON ai_output_type;
CREATE TRIGGER trg_ai_output_type_audit AFTER INSERT OR UPDATE OR DELETE ON ai_output_type
  FOR EACH ROW EXECUTE FUNCTION ai_output_type_audit_fn();

CREATE TABLE IF NOT EXISTS ai_output (
  output_id        uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  app              text        NOT NULL CHECK (app IN ('kavach','dopams','forensic','social-media')),
  output_type      text        NOT NULL REFERENCES ai_output_type,
  subject_ref      text,                                        -- person / case / alert / area reference
  node_path        ltree       NOT NULL,                        -- jurisdiction the output concerns
  payload          jsonb       NOT NULL,
  explanation      jsonb       NOT NULL DEFAULT '{}',
  sources          jsonb       NOT NULL DEFAULT '[]',
  model_ref        text        NOT NULL,                        -- model version or LLM route + prompt version
  requested_by     text        NOT NULL,
  status           varchar(16) NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (status IN
                     ('PENDING_REVIEW','SIGNED_CONCUR','SIGNED_MODIFIED','REJECTED','EXPIRED','INFORMATIONAL')),
  expires_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_ai_output_pending ON ai_output (status, created_at) WHERE status = 'PENDING_REVIEW';
CREATE INDEX IF NOT EXISTS ix_ai_output_path ON ai_output USING gist (node_path);

-- Status on insert is decided by the type, never by the client.
CREATE OR REPLACE FUNCTION ai_output_insert_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t ai_output_type;
BEGIN
  SELECT * INTO t FROM ai_output_type WHERE output_type = NEW.output_type;
  NEW.status := CASE WHEN t.informational THEN 'INFORMATIONAL' ELSE 'PENDING_REVIEW' END;
  NEW.created_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_ai_output_insert ON ai_output;
CREATE TRIGGER trg_ai_output_insert BEFORE INSERT ON ai_output FOR EACH ROW EXECUTE FUNCTION ai_output_insert_fn();

CREATE TABLE IF NOT EXISTS ai_signoff (
  signoff_id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  output_id          uuid        NOT NULL UNIQUE REFERENCES ai_output,
  signer_user_id     text        NOT NULL,
  signer_rank        text        NOT NULL,
  signer_rank_level  smallint    NOT NULL,
  signer_designation text        NOT NULL,
  signer_node_path   ltree       NOT NULL,
  decision           varchar(8)  NOT NULL CHECK (decision IN ('CONCUR','MODIFY','REJECT')),
  modified_payload   jsonb,
  basis              text        NOT NULL CHECK (length(btrim(basis)) >= 20),   -- independent basis (AC-012-2)
  signed_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_signoff_modify_needs_payload CHECK (decision <> 'MODIFY' OR modified_payload IS NOT NULL)
);

-- AC-012-3 / AC-012-5: server timestamp, signer ≠ requester, jurisdiction, rank, not expired, pending only.
CREATE OR REPLACE FUNCTION ai_signoff_insert_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o ai_output; t ai_output_type;
BEGIN
  SELECT * INTO o FROM ai_output WHERE output_id = NEW.output_id FOR UPDATE;
  SELECT * INTO t FROM ai_output_type WHERE output_type = o.output_type;
  IF o.status <> 'PENDING_REVIEW' THEN RAISE EXCEPTION 'AI_SIGNOFF_NOT_PENDING' USING ERRCODE = 'P0001'; END IF;
  IF o.expires_at IS NOT NULL AND o.expires_at <= now() THEN
    UPDATE ai_output SET status = 'EXPIRED' WHERE output_id = o.output_id;
    RAISE EXCEPTION 'AI_SIGNOFF_EXPIRED' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.signer_user_id = o.requested_by THEN RAISE EXCEPTION 'AI_SIGNOFF_SELF' USING ERRCODE = 'P0001'; END IF;
  IF NOT (o.node_path <@ NEW.signer_node_path) THEN RAISE EXCEPTION 'AI_SIGNOFF_OUT_OF_SCOPE' USING ERRCODE = 'P0001'; END IF;
  IF NEW.signer_rank_level < t.min_rank_level THEN RAISE EXCEPTION 'AI_SIGNOFF_RANK' USING ERRCODE = 'P0001'; END IF;
  NEW.signed_at := now();                                       -- client value ignored: no backdating
  UPDATE ai_output SET status = CASE NEW.decision WHEN 'CONCUR' THEN 'SIGNED_CONCUR'
                                                  WHEN 'MODIFY' THEN 'SIGNED_MODIFIED'
                                                  ELSE 'REJECTED' END
   WHERE output_id = o.output_id;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_ai_signoff_insert ON ai_signoff;
CREATE TRIGGER trg_ai_signoff_insert BEFORE INSERT ON ai_signoff FOR EACH ROW EXECUTE FUNCTION ai_signoff_insert_fn();

CREATE OR REPLACE FUNCTION ai_signoff_immutable_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'AI_SIGNOFF_IMMUTABLE' USING ERRCODE = 'P0001'; END $$;
DROP TRIGGER IF EXISTS trg_ai_signoff_immutable ON ai_signoff;
CREATE TRIGGER trg_ai_signoff_immutable BEFORE UPDATE OR DELETE ON ai_signoff
  FOR EACH ROW EXECUTE FUNCTION ai_signoff_immutable_fn();

-- Downstream use: any table acting on an AI output references a signed one.
CREATE OR REPLACE FUNCTION ai_output_is_usable(p_output_id uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT status IN ('SIGNED_CONCUR','SIGNED_MODIFIED','INFORMATIONAL') FROM ai_output WHERE output_id = p_output_id
$$;
