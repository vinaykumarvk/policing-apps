-- AP KAVACH (LLD FR-004 §15, amendment A-7; gap X-06): gateway route logging needs the prompt version and an
-- input hash on every model_prediction_log row (llmRoute / embed / vision write both; never raw input text).
-- Additive and idempotent: ADD COLUMN IF NOT EXISTS only. Harmless on app DBs whose model_prediction_log has the
-- app shape (dopams / social-media: model_id, input_hash, ...) — the columns are nullable and unused by app code.
ALTER TABLE model_prediction_log ADD COLUMN IF NOT EXISTS prompt_version text;
ALTER TABLE model_prediction_log ADD COLUMN IF NOT EXISTS input_sha256 char(64);
