-- ADR-006 P1-05, decision D-P1-7: actors are created without a local credential once the domain accepts only
-- platform access tokens. Forward-only and non-destructive; the column itself is dropped in P1-09 (D-P1-6).
ALTER TABLE user_account ALTER COLUMN password_hash DROP NOT NULL;
