/**
 * Naming lint (TS-FR002-STATIC-01, AC-002-2): static check of the `cctns` tables in migrations/001_cctns_schema.sql.
 * Rules: every cctns table is m_* (master) or t_* (transaction); Oracle-style lower snake case, <= 30 characters for
 * tables and columns; columns whose COMMENT lists a code set ("Codes:") end in _cd (or _flag for Y/N flags);
 * every `timestamp` (without time zone) column ends in _dt. Exit 1 with one line per violation.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const SQL = readFileSync(path.resolve(__dirname, "../migrations/001_cctns_schema.sql"), "utf8");

export function lint(sql: string): { tables: number; columns: number; violations: string[] } {
  const v: string[] = [];
  let columns = 0;
  const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS cctns\.(\w+)\s*\(([\s\S]*?)\n\);/g)];
  const coded = new Set([...sql.matchAll(/COMMENT ON COLUMN cctns\.(\w+)\.(\w+) IS '([^']|'')*Codes:/g)].map((m) => `${m[1]}.${m[2]}`));
  for (const [, t, body] of tables) {
    if (!/^[mt]_[a-z0-9_]+$/.test(t)) v.push(`table ${t}: must be m_* (master) or t_* (transaction), lower snake case`);
    if (t.length > 30) v.push(`table ${t}: longer than 30 characters`);
    for (const line of body.split("\n")) {
      const m = /^\s+([a-z_][a-z0-9_]*)\s+([a-z][a-z0-9 ()]*?)(\s|,|$)/i.exec(line);
      if (!m || ["primary", "unique", "foreign", "check", "constraint"].includes(m[1].toLowerCase())) continue;
      const [col, type] = [m[1], m[2].toLowerCase()];
      columns++;
      if (!/^[a-z][a-z0-9_]*$/.test(col) || col.length > 30) v.push(`column ${t}.${col}: lower snake case, <= 30 characters`);
      if (/^timestamp(\s|$)/.test(type) && !/^timestamptz/.test(type) && !col.endsWith("_dt")) v.push(`column ${t}.${col}: local timestamp must end in _dt`);
      if (coded.has(`${t}.${col}`) && !col.endsWith("_cd") && !col.endsWith("_flag")) v.push(`column ${t}.${col}: code column must end in _cd`);
    }
  }
  return { tables: tables.length, columns, violations: v };
}

if (require.main === module) {
  const r = lint(SQL);
  if (r.violations.length) {
    for (const x of r.violations) console.error(`[NAMING] ${x}`);
    process.exit(1);
  }
  console.log(`[NAMING] ok: ${r.tables} cctns tables, ${r.columns} columns follow the CCTNS naming convention`);
}
