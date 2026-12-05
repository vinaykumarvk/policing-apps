// Live data dictionary (LLD FR-004 §6, D-4.3, D-4.4, D-4.9; AC-004-3, AC-007-2). Discovery by privilege: exactly the
// relations kavach_query can SELECT (read from pg_catalog under SET LOCAL ROLE kavach_query in a read-only
// transaction). Code masters (RLS disabled) contribute their rows (≤ 300) as code lists and allow-terms; transactional
// tables (RLS enabled) contribute columns, comments and CHECK enumerations only — never rows. Fail closed: no table,
// an unreadable table, a dangling FK, no RLS anywhere or > 200 relations → state "failed" (no LLM call, /ready 503).
import { createHash } from "node:crypto";
import { parseSync } from "libpg-query";
import type { Pool } from "pg";
import type { NlDictionary, NlLanguage, PiiKind } from "@puda/api-core";
import { isDbUnavailable, logError } from "@puda/api-core";
import { piiHintFor } from "./pii-hints";
import { EXCLUDED_SCHEMAS, SQL_CHECKS, SQL_COLUMNS, SQL_FOREIGN_KEYS, SQL_QUOTE_IDENT, SQL_RELATIONS, codeRowsSql } from "./dictionary-sql";

export interface DictColumn { name: string; type: string; nullable: boolean; comment: string | null; checkValues?: string[]; piiHint?: PiiKind }
export interface DictTable {
  schema: string; name: string; qualified: string; comment: string | null; isMaster: boolean; rlsEnabled: boolean;
  columns: DictColumn[]; foreignKeys: Array<{ columns: string[]; refTable: string; refColumns: string[] }>; codeRows?: Record<string, unknown>[];
}
export interface DataDictionary { schemas: string[]; tables: DictTable[]; builtAt: string; sha256: string; allowTerms: string[] }
export type DictionaryState = { state: "building" | "ready" | "failed"; problems: string[]; builtAt?: string; unavailable?: boolean };

export interface DictionaryService {
  /** current ready snapshot; rebuilds when older than the TTL (single-flight). Throws DictionaryFailedError when failed. */
  get(): Promise<DataDictionary>;
  refresh(): Promise<void>;
  state(): DictionaryState;
  render(d: DataDictionary, opts: { language: NlLanguage }): string;
  /** api-core hook view (state + render + hints); never throws for a failed dictionary — the pipeline fails closed */
  nlView(): Promise<NlDictionary>;
}

export class DictionaryFailedError extends Error {
  constructor(readonly problems: string[]) { super(`DICTIONARY_FAILED: ${problems[0] ?? "unknown"}`); this.name = "DictionaryFailedError"; }
}

export const MASTER_ROW_LIMIT = 300;

/**
 * Code-master tables whose rows may be shown to the model and used as allow-terms (LLD FR-004 AM-PPB001-5, S1). A table
 * without RLS that is NOT listed is described by its columns only (no rows, no allow-terms), so a person table that
 * lacks RLS can never leak names through the catalog. Override with KAVACH_DICT_MASTER_TABLES (schema.table, comma list).
 */
export const DEFAULT_MASTER_TABLES: readonly string[] = [
  "cctns.m_act", "cctns.m_court", "cctns.m_crime_head", "cctns.m_district", "cctns.m_police_station", "cctns.m_section",
  "cctns.m_state", "fixture_cctns_alt.offence_class", "fixture_cctns_alt.unit_master",
];

/** Master columns that may hold people (officer / owner …): never allow-terms. */
const PERSON_COLUMN_RE = /(officer|person|accused|victim|complainant|witness|relative|father|mother|husband|wife|guardian|owner|incharge|in_charge)|(^|_)(io|sho)(_|$)/;
export const MAX_RELATIONS = 200;
const OMITTED_TYPES = /^(bytea|tsvector|geometry|geography|vector)\b/;
const CELL_MAX = 60;

/** format_type() long forms → the short forms of LLD §6.4 (varchar(12), timestamp …). */
export function shortType(t: string): string {
  return t
    .replace(/^character varying/, "varchar")
    .replace(/^character\b/, "char")
    .replace(/^timestamp\((\d)\) without time zone/, "timestamp($1)")
    .replace(/^timestamp without time zone/, "timestamp")
    .replace(/^timestamp with time zone/, "timestamptz")
    .replace(/^time without time zone/, "time")
    .replace(/^double precision/, "float8");
}

interface RelRow { schema: string; name: string; relkind: string; rls: boolean; comment: string | null; est_rows: string | number; oid: string | number }

/** One read-only discovery transaction as kavach_query (§6.2). */
export async function discover(pool: Pool, opts?: { masterTables?: readonly string[] }): Promise<{ tables: DictTable[]; problems: string[] }> {
  const masterTables = new Set((opts?.masterTables ?? DEFAULT_MASTER_TABLES).map((t) => t.toLowerCase()));
  const c = await pool.connect();
  const problems: string[] = [];
  try {
    await c.query("BEGIN");
    await c.query("SET TRANSACTION READ ONLY");
    await c.query("SET LOCAL statement_timeout = '10s'");
    await c.query("SET LOCAL ROLE kavach_query");
    const rels = (await c.query<RelRow>(SQL_RELATIONS, [[...EXCLUDED_SCHEMAS]])).rows;
    if (rels.length === 0) problems.push("no relation visible to kavach_query");
    if (rels.length > MAX_RELATIONS) problems.push("dictionary too large");
    const oids = rels.map((r) => String(r.oid));
    const byOid = new Map<string, DictTable>();
    for (const r of rels) {
      byOid.set(String(r.oid), {
        schema: r.schema, name: r.name, qualified: `${r.schema}.${r.name}`, comment: r.comment,
        isMaster: !r.rls && masterTables.has(`${r.schema}.${r.name}`.toLowerCase()), rlsEnabled: r.rls,
        columns: [], foreignKeys: [],
      });
    }
    const attnames = new Map<string, Map<number, string>>();
    if (oids.length) {
      const cols = (await c.query<{ oid: string; name: string; type: string; nullable: boolean; comment: string | null; attnum: number }>(SQL_COLUMNS, [oids])).rows;
      for (const col of cols) {
        const t = byOid.get(String(col.oid));
        if (!t) continue;
        if (!attnames.has(String(col.oid))) attnames.set(String(col.oid), new Map());
        attnames.get(String(col.oid))!.set(Number(col.attnum), col.name);
        if (OMITTED_TYPES.test(col.type)) continue;
        const hint = piiHintFor(col.name, t.isMaster);
        t.columns.push({ name: col.name, type: shortType(col.type), nullable: col.nullable, comment: col.comment, ...(hint ? { piiHint: hint } : {}) });
      }
      const checks = (await c.query<{ oid: string; conkey: number[]; def: string }>(SQL_CHECKS, [oids])).rows;
      for (const ck of checks) {
        if (!Array.isArray(ck.conkey) || ck.conkey.length !== 1) continue;
        const colName = attnames.get(String(ck.oid))?.get(Number(ck.conkey[0]));
        const col = byOid.get(String(ck.oid))?.columns.find((x) => x.name === colName);
        if (!col || !/\bIN\b|= ANY/i.test(ck.def)) continue;
        const values = [...ck.def.matchAll(/'([^']*)'/g)].map((m) => m[1]);
        if (values.length) col.checkValues = values;
      }
      const fks = (await c.query<{ oid: string; conkey: number[]; ref_oid: string; confkey: number[] }>(SQL_FOREIGN_KEYS, [oids])).rows;
      for (const fk of fks) {
        const t = byOid.get(String(fk.oid));
        const ref = byOid.get(String(fk.ref_oid));
        if (!t) continue;
        if (!ref) {
          problems.push(`foreign key of ${t.qualified} references an undiscovered table`);
          continue;
        }
        const names = (oid: string, keys: number[]) => keys.map((k) => attnames.get(oid)?.get(Number(k)) ?? `#${k}`);
        t.foreignKeys.push({ columns: names(String(fk.oid), fk.conkey), refTable: ref.qualified, refColumns: names(String(fk.ref_oid), fk.confkey) });
      }
      for (const t of byOid.values()) {
        if (t.columns.length === 0) problems.push(`table ${t.qualified} has no readable column`);
        if (!t.isMaster) continue;
        const q = (await c.query<{ s: string; t: string }>(SQL_QUOTE_IDENT, [t.schema, t.name])).rows[0];
        const rows = (await c.query(codeRowsSql(q.s, q.t))).rows as Record<string, unknown>[];
        if (rows.length <= MASTER_ROW_LIMIT) t.codeRows = rows.map((r) => Object.fromEntries(t.columns.map((col) => [col.name, r[col.name]])));
      }
      if (![...byOid.values()].some((t) => t.rlsEnabled)) problems.push("no row-level security on any discovered table");
    }
    await c.query("COMMIT");
    const tables = [...byOid.values()].sort((a, b) => Number(a.isMaster) - Number(b.isMaster) || a.qualified.localeCompare(b.qualified));
    return { tables, problems };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = v instanceof Date ? v.toISOString() : String(v);
  return s.length > CELL_MAX ? `${s.slice(0, CELL_MAX)}…` : s;
}

/** Prompt text (§6.4); part source "catalog". Transactional tables first, then masters, each alphabetical. */
export function renderDictionary(d: Pick<DataDictionary, "schemas" | "tables">, opts: { language: NlLanguage }): string {
  const lines: string[] = [`DATA DICTIONARY (schemas: ${d.schemas.join(", ")})`];
  if (opts.language === "te") lines.push("(Question language: Telugu — use the Telugu name columns (*_te) for labels.)");
  for (const t of d.tables) {
    lines.push(`${t.isMaster ? "MASTER" : "TABLE"} ${t.qualified}${t.comment ? ` — ${t.comment}` : ""}`);
    for (const col of t.columns) {
      const fk = t.foreignKeys.find((f) => f.columns.length === 1 && f.columns[0] === col.name);
      const parts = [`  ${col.name} ${col.type}${col.nullable ? "" : " NOT NULL"}`];
      if (col.comment) parts.push(` — ${col.comment}`);
      if (fk) parts.push(` FK → ${fk.refTable}(${fk.refColumns.join(", ")})`);
      if (col.checkValues?.length) parts.push(` [values: ${col.checkValues.join(", ")}]`);
      lines.push(parts.join(""));
    }
    for (const fk of t.foreignKeys.filter((f) => f.columns.length > 1)) {
      lines.push(`  FK (${fk.columns.join(", ")}) → ${fk.refTable}(${fk.refColumns.join(", ")})`);
    }
    if (t.codeRows && t.codeRows.length) {
      lines.push(`  CODES (${t.columns.map((c) => c.name).join(" | ")}):`);
      for (const r of t.codeRows) lines.push(`    ${t.columns.map((c) => cell(r[c.name])).join(" | ")}`);
    }
  }
  return lines.join("\n");
}

export function allowTermsOf(tables: DictTable[]): string[] {
  const out = new Set<string>();
  for (const t of tables) {
    if (!t.isMaster || !t.codeRows) continue;
    for (const r of t.codeRows) {
      for (const [col, v] of Object.entries(r)) {
        if (typeof v !== "string" || PERSON_COLUMN_RE.test(col.toLowerCase())) continue;
        const s = v.trim().toLowerCase();
        if (s.length >= 3) out.add(s);
      }
    }
  }
  return [...out].sort();
}

type Ast = Record<string, unknown>;
const isAst = (v: unknown): v is Ast => typeof v === "object" && v !== null && !Array.isArray(v);

function columnRefNames(node: unknown, out: string[]): void {
  if (Array.isArray(node)) { node.forEach((x) => columnRefNames(x, out)); return; }
  if (!isAst(node)) return;
  for (const [k, v] of Object.entries(node)) {
    // count(x) / length(x) yield numbers, never the value itself
    if (k === "FuncCall" && isAst(v) && /^(count|length)$/.test(defaultName({ FuncCall: v }))) continue;
    if (k === "ColumnRef" && isAst(v) && Array.isArray(v.fields)) {
      const last = v.fields[v.fields.length - 1];
      if (isAst(last) && isAst(last.String)) out.push(String(last.String.sval ?? "").toLowerCase());
      if (isAst(last) && "A_Star" in last) out.push("*");
    }
    columnRefNames(v, out);
  }
}

/** PostgreSQL's output name of an unaliased target (column name, function name, else ?column?). */
function defaultName(val: unknown): string {
  if (!isAst(val)) return "?column?";
  if (isAst(val.ColumnRef) && Array.isArray(val.ColumnRef.fields)) {
    const last = val.ColumnRef.fields[val.ColumnRef.fields.length - 1];
    return isAst(last) && isAst(last.String) ? String(last.String.sval ?? "").toLowerCase() : "?column?";
  }
  if (isAst(val.FuncCall) && Array.isArray(val.FuncCall.funcname)) {
    const last = val.FuncCall.funcname[val.FuncCall.funcname.length - 1];
    return isAst(last) && isAst(last.String) ? String(last.String.sval ?? "").toLowerCase() : "?column?";
  }
  if (isAst(val.TypeCast)) return defaultName(val.TypeCast.arg);
  if (isAst(val.CoalesceExpr)) return "coalesce";
  return "?column?";
}

/**
 * Columns that DERIVE from a PII column anywhere in the statement (security review F2): every target list entry whose
 * expression references a PII column (or a name already derived from one — CTEs, sub-queries, aliases) passes the kind
 * on to its output name; repeated to a fixpoint. Over-approximates (a name collision only masks more). null when the
 * statement cannot be parsed (caller then masks every non-master string column).
 */
export function derivedPiiColumns(sql: string, pii: ReadonlyMap<string, PiiKind>): Map<string, PiiKind> | null {
  let tree: unknown;
  try {
    tree = parseSync(sql);
  } catch {
    return null;
  }
  const targets: Array<{ name: string; refs: string[] }> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(collect); return; }
    if (!isAst(node)) return;
    for (const [k, v] of Object.entries(node)) {
      if (k === "ResTarget" && isAst(v)) {
        const refs: string[] = [];
        columnRefNames(v.val, refs);
        targets.push({ name: typeof v.name === "string" ? v.name.toLowerCase() : defaultName(v.val), refs });
      }
      collect(v);
    }
  };
  collect(tree);
  const tainted = new Map<string, PiiKind>(pii);
  for (let changed = true; changed;) {
    changed = false;
    for (const t of targets) {
      if (tainted.has(t.name)) continue;
      const src = t.refs.find((r) => tainted.has(r));
      if (src) { tainted.set(t.name, tainted.get(src)!); changed = true; }
    }
  }
  return tainted;
}

/**
 * PII kind per result column (D-4.12): hinted columns of the transactional tables the statement read; result columns
 * whose own name matches a hint rule (not a code-master column); and, from the executed SQL, every result column
 * DERIVED from a PII column (alias, function, aggregate, CTE). If the SQL cannot be analysed, every result column that
 * is not a code-master column is treated as a person name (default deny: string values are masked).
 */
export function columnHintsFor(d: DataDictionary, tables: string[], resultColumns: string[] = [], sql?: string): Record<string, PiiKind> {
  const read = d.tables.filter((t) => tables.includes(t.qualified));
  const hints: Record<string, PiiKind> = {};
  for (const t of read) for (const c of t.columns) if (c.piiHint) hints[c.name] = c.piiHint;
  const masterCols = new Set(d.tables.filter((t) => t.isMaster).flatMap((t) => t.columns.map((c) => c.name)));
  for (const col of resultColumns) {
    if (hints[col] || masterCols.has(col)) continue;
    const h = piiHintFor(col, false);
    if (h) hints[col] = h;
  }
  if (sql !== undefined) {
    const pii = new Map<string, PiiKind>();
    for (const t of d.tables) for (const c of t.columns) if (c.piiHint) pii.set(c.name.toLowerCase(), c.piiHint);
    const derived = derivedPiiColumns(sql, pii);
    for (const col of resultColumns) {
      if (hints[col]) continue;
      if (derived === null) {
        if (!masterCols.has(col)) hints[col] = "PERSON_NAME";
        continue;
      }
      const k = derived.get(col.toLowerCase());
      if (k) hints[col] = k;
    }
  }
  return hints;
}

export function createDictionaryService(opts: { queryPool: Pool; ttlSeconds: number; now?: () => number; masterTables?: readonly string[] }): DictionaryService {
  const now = opts.now ?? (() => Date.now());
  let snapshot: DataDictionary | null = null;
  let builtAtMs = 0;
  let st: DictionaryState = { state: "building", problems: [] };
  let inflight: Promise<void> | null = null;

  async function build(): Promise<void> {
    const prev = st;
    st = { ...prev, state: snapshot ? prev.state : "building" };
    try {
      const { tables, problems } = await discover(opts.queryPool, { masterTables: opts.masterTables });
      if (problems.length) throw new DictionaryFailedError(problems);
      const schemas = [...new Set(tables.map((t) => t.schema))].sort();
      const base = { schemas, tables };
      const sha256 = createHash("sha256").update(renderDictionary(base, { language: "en" })).digest("hex");
      snapshot = { schemas, tables, builtAt: new Date(now()).toISOString(), sha256, allowTerms: allowTermsOf(tables) };
      builtAtMs = now();
      st = { state: "ready", problems: [], builtAt: snapshot.builtAt };
    } catch (e) {
      const problems = e instanceof DictionaryFailedError ? e.problems : [`discovery failed: ${(e as { code?: string }).code ?? (e as Error).name}`];
      if (snapshot) {
        // keep serving the previous snapshot for one more TTL (§6.5)
        logError("DICTIONARY_REBUILD_FAILED", { problems });
        builtAtMs = now();
        st = { state: "ready", problems: [], builtAt: snapshot.builtAt };
      } else {
        st = { state: "failed", problems, ...(isDbUnavailable(e) ? { unavailable: true } : {}) };
      }
    }
  }

  function refresh(): Promise<void> {
    if (!inflight) inflight = build().finally(() => { inflight = null; });
    return inflight;
  }

  async function get(): Promise<DataDictionary> {
    if (!snapshot || now() - builtAtMs > opts.ttlSeconds * 1000) await refresh();
    if (!snapshot) throw new DictionaryFailedError(st.problems);
    return snapshot;
  }

  async function nlView(): Promise<NlDictionary> {
    let d: DataDictionary;
    try {
      d = await get();
    } catch (e) {
      const problems = e instanceof DictionaryFailedError ? e.problems : ["unavailable"];
      return { state: "failed", problems, allowTerms: [], render: () => "", ...(st.unavailable ? { unavailable: true } : {}) };
    }
    return {
      state: "ready", problems: [], allowTerms: d.allowTerms, sha256: d.sha256, schemas: d.schemas, tables: d.tables.length,
      render: (o) => renderDictionary(d, o),
      columnHints: (tables: string[], resultColumns?: string[], sql?: string) => columnHintsFor(d, tables, resultColumns, sql),
    };
  }

  return { get, refresh, state: () => st, render: renderDictionary, nlView };
}
