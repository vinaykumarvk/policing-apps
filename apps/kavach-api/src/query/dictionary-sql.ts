// Catalog discovery SQL for the live data dictionary (LLD FR-004 §6.2, D-4.3). Runs while `SET LOCAL ROLE kavach_query`
// is active, so has_*_privilege() answers for the generated-SQL role: the dictionary lists exactly what generated SQL
// could read. Identifiers of code-master tables are quoted with quote_ident by the server, never taken from user input.

export const EXCLUDED_SCHEMAS = ["pg_catalog", "information_schema", "cctns_scope", "cctns_truth", "cctns_outbox", "cctns_api"] as const;

export const SQL_RELATIONS = `
SELECT n.nspname AS schema, c.relname AS name, c.relkind, c.relrowsecurity AS rls,
       obj_description(c.oid, 'pg_class') AS comment, c.reltuples::bigint AS est_rows, c.oid::bigint AS oid
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r','v','m','p')
   AND n.nspname <> ALL ($1::text[])
   AND n.nspname NOT LIKE 'pg\\_%'
   AND has_schema_privilege(n.oid, 'USAGE')
   AND has_table_privilege(c.oid, 'SELECT')
 ORDER BY 1, 2`;

export const SQL_COLUMNS = `
SELECT a.attrelid::bigint AS oid, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
       col_description(a.attrelid, a.attnum) AS comment, a.attnum
  FROM pg_attribute a
 WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
   AND has_column_privilege(a.attrelid, a.attnum, 'SELECT')
 ORDER BY a.attrelid, a.attnum`;

export const SQL_CHECKS = `
SELECT conrelid::bigint AS oid, conkey, pg_get_constraintdef(oid) AS def
  FROM pg_constraint WHERE contype = 'c' AND conrelid = ANY($1::oid[])`;

export const SQL_FOREIGN_KEYS = `
SELECT conrelid::bigint AS oid, conkey, confrelid::bigint AS ref_oid, confkey
  FROM pg_constraint WHERE contype = 'f' AND conrelid = ANY($1::oid[])
 ORDER BY conrelid, conname`;

/** Code rows of one master table, as `SELECT * … ORDER BY 1 LIMIT 301` with server-quoted identifiers. */
export const SQL_QUOTE_IDENT = `SELECT quote_ident($1) AS s, quote_ident($2) AS t`;

export function codeRowsSql(quotedSchema: string, quotedTable: string): string {
  return `SELECT * FROM ${quotedSchema}.${quotedTable} ORDER BY 1 LIMIT 301`;
}
