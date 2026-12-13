-- ADR-006 D-P7-2 (p7-contract.md section 2): W3C trace context of the request or consumer span that enqueued the row,
-- { "traceparent": ..., "tracestate"?: ... }, or NULL. Additive and nullable, no default and no backfill; re-runnable.
-- api-core outboxDdl('platform') declares the same column for fresh schemas.
ALTER TABLE "platform".event_outbox ADD COLUMN IF NOT EXISTS trace_context jsonb;
