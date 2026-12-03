-- FR-004 (LLD FR-004 §15, amendment A-8): keyset pagination index for GET /api/v1/query/history (§10.2). Idempotent.
CREATE INDEX IF NOT EXISTS ix_query_log_user_time_id ON kavach.query_log (user_id, created_at DESC, query_id DESC);
