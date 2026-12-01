-- Single-use platform SSO launch tokens: each token's nonce is recorded on
-- first exchange; a second exchange with the same nonce is rejected (replay).
-- Rows older than an hour past expiry are pruned on each exchange.
CREATE TABLE IF NOT EXISTS sso_launch_nonce (
  nonce       text        PRIMARY KEY,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sso_launch_nonce_expires_at ON sso_launch_nonce (expires_at);
