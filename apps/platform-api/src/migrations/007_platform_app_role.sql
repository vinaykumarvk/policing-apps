-- ADR-006 Phase 1, P1-02 (D-P1-4): domain roles move to platform-api. platform_app_role is the source of the roles[]
-- claim in the per-audience access token (D-P1-1). audience is exactly one of the six service ids; granted_by is the
-- admin user id or 'import:<audience>' for rows written by scripts/adr006-p1/import-domain-roles.mjs.
CREATE TABLE IF NOT EXISTS platform.platform_app_role (
  user_id TEXT NOT NULL REFERENCES platform.platform_user (user_id) ON DELETE CASCADE,
  audience TEXT NOT NULL,
  role_key TEXT NOT NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  granted_by TEXT,
  PRIMARY KEY (user_id, audience, role_key),
  CONSTRAINT platform_app_role_audience_ck
    CHECK (audience IN ('dopams', 'forensic', 'social-media', 'kavach', 'iqw', 'knowledge')),
  CONSTRAINT platform_app_role_role_key_ck CHECK (length(btrim(role_key)) BETWEEN 1 AND 64)
);

CREATE INDEX IF NOT EXISTS platform_app_role_audience_idx
  ON platform.platform_app_role (audience, role_key);
