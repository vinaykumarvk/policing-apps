-- 003_data_dictionary_comments.sql — intentionally a no-op (DATA_MODEL §12 "Migration mapping").
-- The statements of FR-002 §3.4 (COMMENT ON every cctns table and column, CAV-B10)
-- are already part of 001_cctns_schema.sql, which is a byte-identical copy of
-- docs/spec/ap-kavach/data-model/schema-cctns-sim.sql (FR-002 §3.2). The file keeps the FR-002 §3.5 apply order
-- 001 -> 002 -> 003 -> 004 -> 005 and the _migrations bookkeeping (5 rows).
SELECT 1;
