-- ADR-006 Phase 1, P1-03 (D-P1-3): platform-api keeps the only session. One row per interactive login; the signed
-- platform cookie carries the sid, and the gateway refuses a sid that is unknown here or has revoked_at set.
-- reverified_at is the last TOTP re-verification (D-P1-5): access tokens minted within 15 minutes of it carry
-- stepup_at. Logout sets revoked_at (rows are kept for audit; nothing is deleted).
CREATE TABLE IF NOT EXISTS platform.platform_session (
  sid UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES platform.platform_user (user_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reverified_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS platform_session_user_live_idx
  ON platform.platform_session (user_id)
  WHERE revoked_at IS NULL;
