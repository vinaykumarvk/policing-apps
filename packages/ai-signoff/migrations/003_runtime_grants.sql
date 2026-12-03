-- packages/ai-signoff migration 003 — runtime grants on the gate tables (LLD FR-012 §3.2, D-15; CAV-B05).
-- Applied to every app DB (kavach, dopams, forensic, social_media) after 001 (and, from P12, 002). Idempotent.
-- Runtime logins become members through the per-service grants (FR-015 WP-6, migrations-grants/grants.sql).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_signoff_runtime') THEN
    CREATE ROLE ai_signoff_runtime NOLOGIN;
  END IF;
END $$;
REVOKE ALL ON ai_output_type, ai_output_type_audit, ai_output, ai_signoff FROM PUBLIC;
GRANT SELECT ON ai_output_type TO ai_signoff_runtime;
GRANT UPDATE (informational, adverse_capable, min_rank_level) ON ai_output_type TO ai_signoff_runtime;
GRANT SELECT, INSERT ON ai_output_type_audit TO ai_signoff_runtime;           -- audit trigger runs as the caller
GRANT USAGE ON SEQUENCE ai_output_type_audit_audit_id_seq TO ai_signoff_runtime;
GRANT SELECT, INSERT ON ai_output TO ai_signoff_runtime;
GRANT UPDATE (status) ON ai_output TO ai_signoff_runtime;                     -- trg_ai_signoff_apply, expire sweep, SELECT … FOR UPDATE
GRANT SELECT ON ai_signoff TO ai_signoff_runtime;
-- AM-012-1 (AMB-17, P11 security review S1): only the API login signs. ai_signoff_runtime (api AND worker logins) reads
-- sign-offs; the NOLOGIN group ai_signoff_signer (granted to <prefix>_api / kavach_api_runtime only, schema-roles.sql)
-- holds INSERT. Pre-created by deploy/db-roles/bootstrap.sql (the migrator administers it); the REVOKE upgrades DBs that
-- applied the earlier 003.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_signoff_signer') THEN
    CREATE ROLE ai_signoff_signer NOLOGIN;
  END IF;
END $$;
REVOKE INSERT ON ai_signoff FROM ai_signoff_runtime;
GRANT SELECT, INSERT ON ai_signoff TO ai_signoff_signer;
-- deliberately absent: DELETE, TRUNCATE, TRIGGER, REFERENCES on any gate table; no privilege on ai_output_use (companion §6 step 4)
