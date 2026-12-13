-- ADR-006 D-P7-2 (p7-contract.md section 2): W3C trace context of the request or consumer span that enqueued the row,
-- { "traceparent": ..., "tracestate"?: ... }, or NULL. Additive and nullable, no default and no backfill; re-runnable.
-- api-core outboxDdl('entity_registry') (002's marker) declares the same column for fresh databases.
ALTER TABLE entity_registry.event_outbox ADD COLUMN IF NOT EXISTS trace_context jsonb;
