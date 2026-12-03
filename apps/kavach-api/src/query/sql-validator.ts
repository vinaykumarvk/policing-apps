// SU-SQL-VALIDATOR (LLD FR-004 §8; AC-004-6, AC-004-7; CAV-B07). Validates LLM-generated SQL on a real PostgreSQL 16
// AST (libpg-query, DEP-NPM-LIBPG-QUERY) before anything reaches the database: exactly one SELECT statement, no
// SELECT INTO / FOR UPDATE / data-modifying CTE, every relation schema-qualified into the discovered schemas and tables,
// only allow-listed functions, no parameters, no XML / TABLESAMPLE constructs. The database is the second line
// (read-only transaction, kavach_query role, RLS — executor.ts); the validator never decides scope.
import { loadModule, parseSync } from "libpg-query";
import { ALLOWED_FUNCTIONS } from "./sql-functions";

export interface SqlValidationPolicy {
  allowedSchemas: string[];
  allowedTables: string[];
  allowedFunctions: string[];
  maxLength: number;
}

export type SqlRejectReason = "PARSE_ERROR" | "NOT_SELECT" | "MULTI_STATEMENT" | "DISALLOWED_SCHEMA" | "DISALLOWED_TABLE" | "DISALLOWED_FUNCTION";

export type SqlValidationResult =
  | { ok: true; normalizedSql: string; tables: string[] }
  | { ok: false; reason: SqlRejectReason; detail: string; repairable: boolean };

export const SQL_MAX_LENGTH = 8000;

let loading: Promise<void> | null = null;
let loaded = false;

/** Loads the WASM parser once; every entry point (app, scripts, tests) awaits this before validating. */
export function initSqlParser(): Promise<void> {
  if (!loading) loading = loadModule().then(() => { loaded = true; });
  return loading;
}

export function policyFrom(d: { schemas: string[]; tables: Array<{ qualified: string }> }): SqlValidationPolicy {
  return {
    allowedSchemas: [...d.schemas],
    allowedTables: d.tables.map((t) => t.qualified),
    allowedFunctions: [...ALLOWED_FUNCTIONS],
    maxLength: SQL_MAX_LENGTH,
  };
}

/** The server-side wrapper of D-4.5 (newline before `)` so a trailing `-- comment` cannot swallow it). */
export function wrapForExecution(sql: string): string {
  return `SELECT q.*, count(*) OVER () AS kavach_total_rows FROM (\n${sql}\n) AS q LIMIT 201`;
}

class Reject extends Error {
  constructor(readonly reason: SqlRejectReason, readonly detail: string, readonly repairable = false) {
    super(`${reason}: ${detail}`);
  }
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Name parts of a funcname / operator-name list (`[{String:{sval}}]`), lower-cased. */
function nameParts(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.map((n) => (isObj(n) && isObj(n.String) ? String(n.String.sval ?? "") : "")).map((s) => s.toLowerCase());
}

const FORBIDDEN_NODES = new Set(["RangeTableSample", "XmlExpr", "XmlSerialize", "RangeTableFunc", "RangeTableFuncCol"]);

interface WalkCtx {
  policy: SqlValidationPolicy;
  tables: Set<string>;
  allowedSchemas: Set<string>;
  allowedTables: Set<string>;
  allowedFunctions: Set<string>;
}

/**
 * Unqualified names resolve to a CTE only where PostgreSQL itself would see that CTE (lexical scoping): inside the
 * SelectStmt that declares the WITH (its body, set-operation arms and sub-queries) and in LATER sibling CTEs — in its
 * own body only when the WITH is RECURSIVE. Anything else unqualified is a table reached through search_path
 * (e.g. pg_catalog.pg_settings) and is rejected (security review F1: a CTE named like a catalog relation must not
 * whitelist the catalog relation elsewhere in the statement).
 */
function checkRangeVar(rv: Json, c: WalkCtx, visible: ReadonlySet<string>): void {
  const relname = str(rv.relname) ?? "";
  const schema = str(rv.schemaname);
  if (str(rv.catalogname)) throw new Reject("DISALLOWED_SCHEMA", `database-qualified relation ${relname}`);
  if (!schema) {
    if (visible.has(relname)) return;
    throw new Reject("DISALLOWED_SCHEMA", `unqualified table ${relname}`, true);
  }
  if (!c.allowedSchemas.has(schema)) throw new Reject("DISALLOWED_SCHEMA", `schema ${schema} is not allowed`);
  const qualified = `${schema}.${relname}`;
  if (!c.allowedTables.has(qualified)) throw new Reject("DISALLOWED_TABLE", `table ${qualified} is not allowed`);
  c.tables.add(qualified);
}

function checkFuncName(funcname: unknown, c: WalkCtx): void {
  const parts = nameParts(funcname);
  if (parts.length === 0 || parts.length > 2) throw new Reject("DISALLOWED_FUNCTION", `function ${parts.join(".")}`);
  if (parts.length === 2 && parts[0] !== "pg_catalog") throw new Reject("DISALLOWED_FUNCTION", `function ${parts.join(".")}`);
  const name = parts[parts.length - 1];
  if (!c.allowedFunctions.has(name)) throw new Reject("DISALLOWED_FUNCTION", `function ${name} is not allowed`);
}

/** One SelectStmt: its WITH list scopes the CTE names for the rest of the statement (see checkRangeVar). */
function walkSelect(sel: Json, c: WalkCtx, visible: ReadonlySet<string>): void {
  if (sel.intoClause) throw new Reject("NOT_SELECT", "SELECT INTO");
  if (Array.isArray(sel.lockingClause) && sel.lockingClause.length > 0) throw new Reject("NOT_SELECT", "FOR UPDATE/SHARE");
  let inner = new Set(visible);
  const withClause = isObj(sel.withClause) ? sel.withClause : null;
  if (withClause) {
    const ctes = (Array.isArray(withClause.ctes) ? withClause.ctes : [])
      .map((x) => (isObj(x) && isObj(x.CommonTableExpr) ? x.CommonTableExpr : null))
      .filter((x): x is Json => x !== null);
    const names = ctes.map((x) => String(x.ctename ?? ""));
    const recursive = withClause.recursive === true;
    ctes.forEach((cte, i) => {
      const q = cte.ctequery;
      if (!isObj(q) || !isObj(q.SelectStmt)) throw new Reject("NOT_SELECT", "data-modifying CTE");
      const seen = new Set(inner);
      for (const n of recursive ? names : names.slice(0, i)) seen.add(n);
      walkSelect(q.SelectStmt, c, seen);
      // every other part of the CTE node (search/cycle clauses, column aliases) holds no relation
    });
    inner = new Set([...inner, ...names]);
  }
  for (const [key, value] of Object.entries(sel)) {
    if (key === "withClause") continue;
    walk(value, c, inner);
  }
}

/** Depth-first over every object and array of the AST (first failure wins). */
function walk(node: unknown, c: WalkCtx, visible: ReadonlySet<string>): void {
  if (Array.isArray(node)) {
    for (const x of node) walk(x, c, visible);
    return;
  }
  if (!isObj(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (FORBIDDEN_NODES.has(key)) throw new Reject("DISALLOWED_FUNCTION", `${key} is not allowed`);
    if (key === "ParamRef") throw new Reject("PARSE_ERROR", "parameters are not allowed");
    if (key === "SelectStmt" && isObj(value)) {
      walkSelect(value, c, visible);
      continue;
    }
    if (key === "CommonTableExpr") throw new Reject("NOT_SELECT", "CTE outside a SELECT"); // only reachable via walkSelect
    if (key === "RangeVar" && isObj(value)) checkRangeVar(value, c, visible);
    if (key === "FuncCall" && isObj(value)) checkFuncName(value.funcname, c);
    // Operators named with a schema (OPERATOR(s.op)) — only pg_catalog operators are allowed.
    if (key === "A_Expr" && isObj(value)) {
      const parts = nameParts(value.name);
      if (parts.length > 1 && parts[0] !== "pg_catalog") throw new Reject("DISALLOWED_FUNCTION", `operator ${parts.join(".")}`);
    }
    walk(value, c, visible);
  }
  // Defence in depth: a relation or function message emitted without its Node wrapper is still checked.
  if (typeof node.relname === "string" && !("RangeVar" in node)) checkRangeVar(node, c, visible);
  if (Array.isArray(node.funcname) && !("FuncCall" in node)) checkFuncName(node.funcname, c);
}

function sliceUtf8(sql: string, start: number, len: number): string {
  const buf = Buffer.from(sql, "utf8");
  const end = len > 0 ? Math.min(buf.length, start + len) : buf.length;
  return buf.subarray(start, end).toString("utf8");
}

export function normalize(text: string): string {
  return text.trim().replace(/;+\s*$/, "").trim();
}

export function validateGeneratedSql(sql: string, policy: SqlValidationPolicy): SqlValidationResult {
  if (!loaded) throw new Error("SQL_PARSER_NOT_LOADED: call initSqlParser() first");
  if (typeof sql !== "string" || sql.length > policy.maxLength) {
    return { ok: false, reason: "PARSE_ERROR", detail: "too long", repairable: false };
  }
  if (sql.trim() === "") return { ok: false, reason: "PARSE_ERROR", detail: "empty statement", repairable: false };
  let tree: Json;
  try {
    tree = parseSync(sql) as Json;
  } catch (e) {
    return { ok: false, reason: "PARSE_ERROR", detail: (e as Error).message.slice(0, 200), repairable: true };
  }
  const stmts = Array.isArray(tree.stmts) ? (tree.stmts as Json[]) : [];
  if (stmts.length === 0) return { ok: false, reason: "PARSE_ERROR", detail: "empty statement", repairable: false };
  if (stmts.length !== 1) return { ok: false, reason: "MULTI_STATEMENT", detail: `${stmts.length} statements`, repairable: false };
  const raw = stmts[0];
  const stmt = raw.stmt;
  if (!isObj(stmt) || !("SelectStmt" in stmt)) {
    const kind = isObj(stmt) ? Object.keys(stmt)[0] ?? "unknown" : "unknown";
    return { ok: false, reason: "NOT_SELECT", detail: kind, repairable: false };
  }
  const ctx: WalkCtx = {
    policy,
    tables: new Set(),
    allowedSchemas: new Set(policy.allowedSchemas),
    allowedTables: new Set(policy.allowedTables),
    allowedFunctions: new Set(policy.allowedFunctions.map((f) => f.toLowerCase())),
  };
  try {
    walk(stmt, ctx, new Set());
  } catch (e) {
    if (e instanceof Reject) return { ok: false, reason: e.reason, detail: e.detail, repairable: e.repairable };
    throw e;
  }
  const loc = typeof raw.stmt_location === "number" ? raw.stmt_location : 0;
  const len = typeof raw.stmt_len === "number" ? raw.stmt_len : 0;
  const normalizedSql = normalize(sliceUtf8(sql, loc, len));
  return { ok: true, normalizedSql, tables: [...ctx.tables].sort() };
}
