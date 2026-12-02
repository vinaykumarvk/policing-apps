-- FR-015 security review M-4 (AP KAVACH P05): TOTP replay protection.
-- Additive: the last RFC 6238 time-step accepted for each user; a login whose code's step is <= this value is refused.
-- NULL = no code accepted yet. Data-model amendment needed for docs/spec/ap-kavach/data-model (platform.platform_user).
ALTER TABLE platform.platform_user ADD COLUMN IF NOT EXISTS totp_last_step bigint;
