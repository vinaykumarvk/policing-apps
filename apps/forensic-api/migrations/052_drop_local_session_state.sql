-- ADR-006 P1-09, decision D-P1-6: drop forensic's local session tables and local credential columns.
--
-- IRREVERSIBLE. This migration destroys data. It cannot be undone by another migration; the only way back is a restore
-- from the pre-deploy backup below. Forward-only and idempotent (every statement is IF EXISTS).
--
-- Dropped tables:
--   public.auth_token_denylist     (024 token_revocation: per-jti logout deny-list)
--   public.auth_session_activity   (026 session_activity: idle-timeout tracker)
--   public.sso_launch_nonce        (048 sso_launch_nonce: retired launch-exchange replay guard)
--   public.stepup_session          (036 sub_ac_gaps: local step-up sessions; step-up now comes from the platform token)
-- Dropped columns of public.user_account:
--   password_hash, tokens_revoked_before, mfa_enabled, mfa_secret_enc, mfa_backup_codes_enc, mfa_enrolled_at,
--   failed_login_attempts, locked_until, last_failed_login
--   (001 init, 024 token_revocation, 020 account_lockout, 023 mfa: local password, lockout and MFA state)
-- Dependent objects removed with them (they only ever touched the dropped tables):
--   function public.cleanup_expired_tokens()   (024)  and  function public.cleanup_stale_sessions()   (026)
--   data_retention_policy row table_name = 'auth_token_denylist' (022), otherwise run_data_retention() would
--   EXECUTE a DELETE against a missing table and abort the whole retention run.
-- Kept: user_account (identity rows, foreign keys and history stay attached), role, user_role.
--
-- Precondition: the ADR-006 P1-05 / P1-06 code (platform access tokens only, no local login, no deny-list, no
-- stepup_session) is live on EVERY forensic-api revision serving traffic, and the P1-07 UIs are live. An older revision
-- still reads these objects. Follow docs/spec/adr006-p1/deploy-runbook.md; this file is its last step.
--
-- Backup, run by the operator immediately before deploy (migrator login; the URL comes from the env, never the
-- command line), then copy the files to the deployment's backup bucket:
--   pg_dump "$FORENSIC_MIGRATOR_DATABASE_URL" --data-only -t public.auth_token_denylist   -f forensic-auth_token_denylist.sql
--   pg_dump "$FORENSIC_MIGRATOR_DATABASE_URL" --data-only -t public.auth_session_activity -f forensic-auth_session_activity.sql
--   pg_dump "$FORENSIC_MIGRATOR_DATABASE_URL" --data-only -t public.sso_launch_nonce      -f forensic-sso_launch_nonce.sql
--   pg_dump "$FORENSIC_MIGRATOR_DATABASE_URL" --data-only -t public.stepup_session        -f forensic-stepup_session.sql
--   pg_dump "$FORENSIC_MIGRATOR_DATABASE_URL" --data-only -t public.user_account          -f forensic-user_account.sql
--   gcloud storage cp forensic-*.sql "gs://$BACKUP_BUCKET/adr006-p1-09/$(date -u +%Y%m%dT%H%M%SZ)/"

BEGIN;

DROP FUNCTION IF EXISTS cleanup_expired_tokens();
DROP FUNCTION IF EXISTS cleanup_stale_sessions();
DELETE FROM data_retention_policy WHERE table_name = 'auth_token_denylist';

DROP TABLE IF EXISTS auth_token_denylist;
DROP TABLE IF EXISTS auth_session_activity;
DROP TABLE IF EXISTS sso_launch_nonce;
DROP TABLE IF EXISTS stepup_session;

ALTER TABLE user_account
  DROP COLUMN IF EXISTS password_hash,
  DROP COLUMN IF EXISTS tokens_revoked_before,
  DROP COLUMN IF EXISTS mfa_enabled,
  DROP COLUMN IF EXISTS mfa_secret_enc,
  DROP COLUMN IF EXISTS mfa_backup_codes_enc,
  DROP COLUMN IF EXISTS mfa_enrolled_at,
  DROP COLUMN IF EXISTS failed_login_attempts,
  DROP COLUMN IF EXISTS locked_until,
  DROP COLUMN IF EXISTS last_failed_login;

COMMIT;
