// Rehearsal scoring (LLD FR-007 §8.4, D-7.7, D-7.9; AC-007-3; AMB-11/12) — pure functions.
// answer 3/0 and justification 1/0 are computed here; presentation 1/0 is entered by a human reviewer (score-presentation).
import { rowsMatch, type ExpectedResult } from "../evaluation/row-compare";
import { parseSync } from "libpg-query";
import { initSqlParser } from "../query/sql-validator";

/** Loads the SQL parser (WASM) once; call before scoring ALT_SCHEMA items. */
export const initScoring = initSqlParser;

export type ItemKind = "rows" | "docs" | "mixed" | "image";
export type Category = "COUNT" | "TREND" | "JOIN" | "TELUGU" | "DOCS" | "MIXED" | "IMAGE";

export interface RehearsalExpected {
  category: Category;
  kind: ItemKind;
  columns?: string[];
  rows?: unknown[][];
  orderSensitive?: boolean;
  documents?: string[];
  mustMention?: string[];
  file?: string;
  mustInclude?: { plates?: string[]; categories?: string[]; text?: string[] };
}

/** A flow completed when a response arrived with a contract status and a JSON body (D-7.9). */
export const FLOW_OK_STATUSES = new Set([200, 201, 403, 404, 422, 429, 503]);
export function flowOk(status: number, body: unknown): boolean {
  return FLOW_OK_STATUSES.has(status) && body !== null && typeof body === "object";
}

export interface DocsContext {
  /** citation documentId → document sha256 (null when the document listing did not contain it) */
  docSha: Map<string, string | null>;
  /** "documentId/chunkId" → HTTP status of GET /api/v1/documents/{documentId}/excerpts/{chunkId} */
  excerptStatus: Map<string, number>;
}

export interface ScoreInput {
  expected: RehearsalExpected;
  status: number;
  body: unknown;
  docs?: DocsContext;
  /** image items: sha256 of the local file sent */
  localSha256?: string;
  /** ALT_SCHEMA: every relation in `sql` must start with `<schemaOnly>.` */
  schemaOnly?: string;
}

export interface ScoreResult {
  answer: 0 | 3;
  justification: 0 | 1;
  checks: Record<string, boolean | string[] | number>;
}

type Q = {
  sql?: string | null; rows?: Record<string, unknown>[]; rationale?: string | null; answer?: string;
  citations?: Array<{ documentId: string; chunkId: string }>; trace?: Array<{ step: string }>;
};

function rowsRule(e: RehearsalExpected, b: Q): { answer: boolean; just: boolean } {
  const exp: ExpectedResult | null = e.columns && e.rows ? { columns: e.columns, rows: e.rows, orderSensitive: !!e.orderSensitive } : null;
  const answer = rowsMatch(exp, { rows: Array.isArray(b.rows) ? b.rows : [] });
  const steps = (b.trace ?? []).map((t) => t.step);
  const ex = steps.indexOf("EXECUTE");
  const ra = steps.lastIndexOf("RATIONALE");
  const just = !!(b.rationale && b.rationale.trim()) && !!(b.sql && b.sql.trim()) && ex >= 0 && ra > ex;
  return { answer, just };
}

function docsRule(e: RehearsalExpected, b: Q, ctx: DocsContext | undefined): { answer: boolean; just: boolean } {
  const cits = b.citations ?? [];
  const wanted = new Set((e.documents ?? []).map((s) => s.toLowerCase()));
  const cited = cits.some((c) => {
    const sha = ctx?.docSha.get(c.documentId);
    return !!sha && wanted.has(sha.toLowerCase());
  });
  const text = (b.answer ?? "").toLowerCase();
  const mentions = (e.mustMention ?? []).every((m) => text.includes(m.toLowerCase()));
  const answer = cits.length >= 1 && cited && mentions;
  const just = cits.length >= 1 && cits.every((c) => ctx?.excerptStatus.get(`${c.documentId}/${c.chunkId}`) === 200);
  return { answer, just };
}

/** Plate normalisation: upper-case, spaces and hyphens removed (e.g. "AP 39 AB-1234" → "AP39AB1234"). */
export function normalisePlate(p: string): string {
  return p.toUpperCase().replace(/[\s-]/g, "");
}

function imageRule(e: RehearsalExpected, b: unknown, localSha256?: string): { answer: boolean; just: boolean } {
  const r = (b as { result?: { plates?: string[]; objects?: Array<{ category: string }>; text?: string[]; description?: string }; visionModel?: string; sha256?: string }) ?? {};
  const res = r.result ?? {};
  const plates = new Set((res.plates ?? []).map(normalisePlate));
  const cats = new Set((res.objects ?? []).map((o) => o.category));
  const text = (res.text ?? []).join(" ").toLowerCase();
  const mi = e.mustInclude ?? {};
  const answer = (mi.plates ?? []).every((p) => plates.has(normalisePlate(p)))
    && (mi.categories ?? []).every((c) => cats.has(c))
    && (mi.text ?? []).every((t) => text.includes(t.toLowerCase()));
  const just = !!(res.description && res.description.trim()) && !!(r.visionModel && r.visionModel.trim()) && !!localSha256 && r.sha256 === localSha256;
  return { answer, just };
}

/**
 * Relations referenced by `sql` (§8.4 "parsed with the FR-004 validator's parser"): every RangeVar of the PostgreSQL AST
 * as `schema.name` (unqualified names that are not CTE names are returned bare, so they fail a schema-only check).
 * null when the SQL does not parse. Requires initScoring() first.
 */
export function sqlRelations(sql: string): string[] | null {
  let tree: unknown;
  try {
    tree = parseSync(sql);
  } catch {
    return null;
  }
  const ctes = new Set<string>();
  const rels = new Set<string>();
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!n || typeof n !== "object") return;
    const o = n as Record<string, unknown>;
    if (o.CommonTableExpr && typeof (o.CommonTableExpr as { ctename?: string }).ctename === "string") ctes.add((o.CommonTableExpr as { ctename: string }).ctename);
    if (o.RangeVar) {
      const rv = o.RangeVar as { schemaname?: string; relname?: string };
      if (rv.relname) rels.add(rv.schemaname ? `${rv.schemaname}.${rv.relname}` : rv.relname);
    }
    for (const v of Object.values(o)) walk(v);
  };
  walk(tree);
  return [...rels].filter((r) => r.includes(".") || !ctes.has(r)).sort();
}

export function scoreItem(i: ScoreInput): ScoreResult {
  const okStatus = i.expected.kind === "image" ? 201 : 200;
  if (i.status !== okStatus || !i.body || typeof i.body !== "object") {
    return { answer: 0, justification: 0, checks: { status: false } };
  }
  const b = i.body as Q;
  let r: { answer: boolean; just: boolean };
  const checks: ScoreResult["checks"] = { status: true };
  switch (i.expected.kind) {
    case "rows":
      r = rowsRule(i.expected, b);
      break;
    case "docs":
      r = docsRule(i.expected, b, i.docs);
      break;
    case "mixed": {
      const a = rowsRule(i.expected, b);
      const d = docsRule(i.expected, b, i.docs);
      checks.rows = a.answer;
      checks.docs = d.answer;
      r = { answer: a.answer && d.answer, just: a.just && d.just };
      break;
    }
    case "image":
      r = imageRule(i.expected, i.body, i.localSha256);
      break;
    default:
      r = { answer: false, just: false };
  }
  let answer = r.answer;
  if (i.schemaOnly) {
    const rels = b.sql ? sqlRelations(b.sql) : null;
    const only = !!rels && rels.length > 0 && rels.every((t) => t.toLowerCase().startsWith(`${i.schemaOnly!.toLowerCase()}.`));
    checks.schemaOnly = only;
    if (rels) checks.sqlSchemas = [...new Set(rels.map((t) => t.split(".")[0]))];
    if (!only) answer = false;
  }
  checks.answer = answer;
  checks.justification = r.just;
  return { answer: answer ? 3 : 0, justification: r.just ? 1 : 0, checks };
}
