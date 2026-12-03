// SU-SQL-VALIDATOR function allow-list (LLD FR-004 §8, amendment A-5). Exact list: `trim` parses to btrim/ltrim/rtrim,
// `extract` to extract; coalesce / nullif / greatest / least are not FuncCall nodes. Everything else is rejected
// (set_config, current_setting, pg_sleep, dblink, lo_import, pg_read_file, pg_ls_dir, cctns_scope.bind_scope, in_scope …).
export const ALLOWED_FUNCTIONS: readonly string[] = Object.freeze([
  "count", "sum", "avg", "min", "max", "date_trunc", "extract", "date_part", "round", "to_char", "to_date", "now",
  "lower", "upper", "btrim", "ltrim", "rtrim", "length", "substring", "concat", "abs", "ceil", "floor", "string_agg",
  "array_agg", "row_number", "rank", "dense_rank", "lag", "lead", "percentile_cont", "stddev", "age",
]);
