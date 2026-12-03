-- AP KAVACH P12 — caveat CAV-P02-D (phased-plan amendment AM-P02-D): the hash-chained audit tables were protected
-- by DO INSTEAD NOTHING rules (019_audit_hash_chain), which turn an UPDATE/DELETE into a silent no-op (0 rows)
-- instead of an error. Replace the rules with raising triggers: UPDATE / DELETE / TRUNCATE now fail with
-- AUDIT_APPEND_ONLY (P0001; contracts/error-taxonomy.yaml ERR-AUDIT_APPEND_ONLY) for every login, including the
-- owner. Runtime logins additionally hold no UPDATE/DELETE privilege (migrations-grants/grants.sql → 42501).
-- DDL only (rules dropped, triggers created); no row is read or changed. Idempotent.
CREATE OR REPLACE FUNCTION audit_append_only_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AUDIT_APPEND_ONLY: % is append-only (% refused)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'P0001';
END $$;

DROP RULE IF EXISTS audit_event_no_update ON audit_event;
DROP RULE IF EXISTS audit_event_no_delete ON audit_event;
DROP TRIGGER IF EXISTS trg_audit_event_append_only ON audit_event;
CREATE TRIGGER trg_audit_event_append_only BEFORE UPDATE OR DELETE ON audit_event FOR EACH ROW EXECUTE FUNCTION audit_append_only_fn();
DROP TRIGGER IF EXISTS trg_audit_event_no_truncate ON audit_event;
CREATE TRIGGER trg_audit_event_no_truncate BEFORE TRUNCATE ON audit_event FOR EACH STATEMENT EXECUTE FUNCTION audit_append_only_fn();

DROP RULE IF EXISTS custody_event_no_update ON custody_event;
DROP RULE IF EXISTS custody_event_no_delete ON custody_event;
DROP TRIGGER IF EXISTS trg_custody_event_append_only ON custody_event;
CREATE TRIGGER trg_custody_event_append_only BEFORE UPDATE OR DELETE ON custody_event FOR EACH ROW EXECUTE FUNCTION audit_append_only_fn();
DROP TRIGGER IF EXISTS trg_custody_event_no_truncate ON custody_event;
CREATE TRIGGER trg_custody_event_no_truncate BEFORE TRUNCATE ON custody_event FOR EACH STATEMENT EXECUTE FUNCTION audit_append_only_fn();
