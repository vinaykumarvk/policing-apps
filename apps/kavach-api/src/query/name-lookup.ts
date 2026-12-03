// Known-name lookup (LLD FR-004 §7.3 step 3; D-4.10 rule (c)). Word n-grams of the question are looked up against the
// person-name columns of the dictionary INSIDE the caller's bound scope (RLS), so only names the caller could see
// anyway are found; each hit becomes a known value masked everywhere (incl. Telugu names typed without a cue).
// Identifiers come from the dictionary through quote_ident; the candidates are one bound text[] parameter.
import type { Pool } from "pg";
import { COMMON_WORDS, type NlDictionary, type NlPrincipal } from "@puda/api-core";
import type { DataDictionary } from "./dictionary";
import { withBoundScope } from "./scope-binder";

export const NAME_LOOKUP_TIMEOUT_MS = 3000;
const MAX_CANDIDATES = 300;
const MAX_HITS = 50;
const SPLIT = /[\s,.;:!?()"']+/u;

export function nameCandidates(question: string, allowTerms: Iterable<string>): string[] {
  const allow = new Set([...allowTerms].map((s) => s.toLowerCase()));
  const tokens = question.split(SPLIT).filter(Boolean);
  const out = new Set<string>();
  for (let n = 1; n <= 4; n++) {
    for (let i = 0; i + n <= tokens.length; i++) {
      const gram = tokens.slice(i, i + n);
      const text = gram.join(" ");
      if (text.length < 3) continue;
      if (gram.every((t) => allow.has(t.toLowerCase()) || COMMON_WORDS.has(t.toLowerCase()) || /^\d+$/.test(t))) continue;
      out.add(text);
      if (out.size >= MAX_CANDIDATES) return [...out];
    }
  }
  return [...out];
}

/** Builds the UNION ALL lookup over every PERSON_NAME-hinted column of a transactional table (null if none). */
export async function buildLookupSql(pool: Pool, d: DataDictionary): Promise<string | null> {
  const cols: Array<{ schema: string; table: string; column: string }> = [];
  for (const t of d.tables) {
    if (t.isMaster) continue;
    for (const c of t.columns) if (c.piiHint === "PERSON_NAME") cols.push({ schema: t.schema, table: t.name, column: c.name });
  }
  if (!cols.length) return null;
  const parts: string[] = [];
  for (const c of cols) {
    const r = await pool.query<{ s: string; t: string; c: string }>("SELECT quote_ident($1) AS s, quote_ident($2) AS t, quote_ident($3) AS c", [c.schema, c.table, c.column]);
    const q = r.rows[0];
    parts.push(`SELECT ${q.c}::text AS v FROM ${q.s}.${q.t} WHERE ${q.c}::text = ANY($1::text[])`);
  }
  return `SELECT DISTINCT v FROM (${parts.join(" UNION ALL ")}) s LIMIT ${MAX_HITS}`;
}

export function createNameLookup(opts: { queryPool: Pool; dictionary: () => Promise<DataDictionary> }) {
  let cache: { sha: string; sql: string | null } | null = null;
  return async function lookupKnownNames(i: { question: string; principal: NlPrincipal; dictionary: NlDictionary | null; allowTerms: string[] }): Promise<string[]> {
    const d = await opts.dictionary();
    if (!cache || cache.sha !== d.sha256) cache = { sha: d.sha256, sql: await buildLookupSql(opts.queryPool, d) };
    const sql = cache.sql;
    const candidates = nameCandidates(i.question, i.allowTerms);
    if (!sql || !candidates.length) return [];
    const res = await withBoundScope(opts.queryPool, i.principal.scopePaths, NAME_LOOKUP_TIMEOUT_MS, (c) =>
      c.query({ text: sql, values: [candidates], queryMode: "extended" } as never),
    );
    return ((res as { rows: Array<{ v: string }> }).rows).map((r) => r.v).filter((v) => typeof v === "string" && v.trim().length >= 3);
  };
}
