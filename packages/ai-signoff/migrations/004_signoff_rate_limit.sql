-- packages/ai-signoff migration 004 — shared sign-off rate-limit counters (PPB-002 / AM-PPB002; P11 security review S4).
-- Applied to the domain app DBs (dopams, forensic, social_media) after 003; kavach keeps every limiter in
-- kavach.rate_limit_counter (kavach-api migration 015). Forward-only and idempotent.
-- The sign-off route limiters (signoffRateLimit: 60 / min / user, D-17) count here through api-core
-- createPgRateLimitStore, so the limit holds across every api replica of the app. One row per key and window, updated
-- by an atomic INSERT … ON CONFLICT DO UPDATE … RETURNING; rows past reset_at are deleted opportunistically.
-- UNLOGGED: counters need no crash durability and a write per sign-off stays off the WAL.
CREATE UNLOGGED TABLE IF NOT EXISTS ai_signoff_rate_limit (
  key       text        PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 600),
  hits      integer     NOT NULL CHECK (hits >= 1),
  reset_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ai_signoff_rate_limit_reset ON ai_signoff_rate_limit (reset_at);
REVOKE ALL ON ai_signoff_rate_limit FROM PUBLIC;
-- only the API login signs (AMB-17), so only it rate-limits sign-offs: ai_signoff_signer (created by 003 / bootstrap.sql)
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_signoff_rate_limit TO ai_signoff_signer;
