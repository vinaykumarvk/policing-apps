-- FR-006 (LLD FR-006 §10, amendment A-1 / DATA_MODEL FR-006 A-1): the uploader's posting paths at upload time, for
-- SR-IMAGE-READ (AMB-09 — read by officers whose posting covers the uploader's node AT UPLOAD, never re-resolved).
-- Idempotent: schema-kavach.sql (001) already carries the same statements since the data-model amendment.
ALTER TABLE kavach.image_upload ADD COLUMN IF NOT EXISTS uploader_scope_paths ltree[] NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS ix_image_upload_user_time ON kavach.image_upload (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_image_upload_scope ON kavach.image_upload USING gist (uploader_scope_paths);
