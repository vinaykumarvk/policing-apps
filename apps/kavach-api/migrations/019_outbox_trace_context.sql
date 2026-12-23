-- ADR-006 D-P7-2 (p7-contract.md section 2): W3C trace context of the request or consumer span that enqueued the row,
-- { "traceparent": ..., "tracestate"?: ... }, or NULL. Additive and nullable, no default and no backfill; re-runnable.
-- 018 created kavach.event_outbox in the shape of api-core outboxDdl("kavach"), which now declares this column too.
ALTER TABLE kavach.event_outbox ADD COLUMN IF NOT EXISTS trace_context jsonb;
