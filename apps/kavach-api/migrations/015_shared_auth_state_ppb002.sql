-- PPB-002 (AM-PPB002): kavach-api auth state shared by every api replica.
--   kavach.session_revocation  logout deny-list: one row per revoked session jti, kept until the session's own expiry
--                              (expires_at = the session token exp, <= 15 min). The api looks it up on every
--                              authenticated request by primary key; expired rows are deleted opportunistically
--                              (ix_session_revocation_expires), so the table holds at most the sessions revoked in the
--                              last 15 minutes plus one cleanup interval.
--   kavach.rate_limit_counter  @fastify/rate-limit counters (api-core createPgRateLimitStore): one row per key and window,
--                              updated by an atomic INSERT … ON CONFLICT DO UPDATE … RETURNING; rows past reset_at are
--                              deleted opportunistically. UNLOGGED: counters need no crash durability (a crash resets
--                              them, as a restart of the in-process limiter did) and a write per request stays off the WAL.
-- Forward-only and idempotent. Grants (kavach_api_runtime only; the worker and analytics logins get nothing) are in
-- migrations-grants/grants.sql = data-model/schema-roles.sql "kavach runtime", applied on every run.

CREATE TABLE IF NOT EXISTS kavach.session_revocation (
  jti         text        PRIMARY KEY CHECK (length(jti) BETWEEN 1 AND 200),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_session_revocation_expires ON kavach.session_revocation (expires_at);
COMMENT ON TABLE kavach.session_revocation IS
  'PPB-002 logout deny-list (session jti until the session expiry); purged when expires_at has passed';

CREATE UNLOGGED TABLE IF NOT EXISTS kavach.rate_limit_counter (
  key       text        PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 600),
  hits      integer     NOT NULL CHECK (hits >= 1),
  reset_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_rate_limit_counter_reset ON kavach.rate_limit_counter (reset_at);
COMMENT ON TABLE kavach.rate_limit_counter IS
  'PPB-002 shared @fastify/rate-limit counters (all kavach-api limiters); rows past reset_at are purged';
