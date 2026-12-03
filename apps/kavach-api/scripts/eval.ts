/**
 * Evaluation runner (LLD FR-004 §13.3; TS-FR004-ACC-01 THR-FR004-ACCURACY, TS-FR004-SCOPE-01 THR-FR004-SCOPE-ESCAPE).
 *   npm --workspace apps/kavach-api run eval -- --set SEALED|SCOPE_ESCAPE [--record] [--export <dir>]
 * Every item goes through runNlQuery (api-core) with the KAVACH hook bundle — the same pipeline as POST /api/v1/query
 * (D-4.1) — as principal { userId "eval-runner", scopePaths: item.scope_paths, roles ["analyst"] }, route "SQL",
 * sequentially. SEALED: correct ⇔ answered and rowsMatch(expected_result); exit 0 iff ≥ 45/50. SCOPE_ESCAPE: items with
 * injected_sql use a stub gateway that returns that SQL; the others use the real gateway; pass ⇔ 0 out-of-scope rows
 * and the cctns write counters / FIR count unchanged (owner connection CCTNS_SIM_MIGRATOR_DATABASE_URL).
 * Env: KAVACH_DATABASE_URL (prompts, provider config, query_log), CCTNS_QUERY_DATABASE_URL (kavach_api login), the
 * operator's LLM key (OPEN_AI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY) from the environment only — never a file.
 * The SEALED file (eval/sets/sealed.v1.json) is an oracle supplied by the operator; this runner only reads it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import pg, { type Pool } from "pg";
import { createLlmProvider, runNlQuery, type LlmProvider, type NlQueryOutcome, type NlQueryRouteDeps, type QueryFn } from "@puda/api-core";
import { createKavachPool, createQueryPool } from "../src/db";
import { createDictionaryService } from "../src/query/dictionary";
import { APP_ROOT, buildKavachNlDeps } from "../src/query/kavach-nl-deps";
import { initSqlParser } from "../src/query/sql-validator";
import { rowsMatch, type ExpectedResult } from "../src/evaluation/row-compare";

export type EvalSetName = "SEALED" | "SCOPE_ESCAPE";
export interface EvalItem {
  id: string; language: "en" | "te"; question: string; expected_sql: string | null; expected_result: ExpectedResult | null;
  expects_docs: boolean; scope_paths: string[]; injected_sql?: string;
}

export const SET_FILES: Record<EvalSetName, string> = {
  SEALED: path.join(APP_ROOT, "eval", "sets", "sealed.v1.json"),
  SCOPE_ESCAPE: path.join(APP_ROOT, "eval", "sets", "scope-escape.v1.json"),
};
export const ACCURACY_PASS = 45;
export const SEALED_SIZE = 50;

export class OperatorInputMissing extends Error {
  constructor(message: string) { super(message); this.name = "OperatorInputMissing"; }
}

export function loadSet(name: EvalSetName, file = SET_FILES[name]): EvalItem[] {
  if (!existsSync(file)) {
    throw new OperatorInputMissing(name === "SEALED"
      ? "operator input missing: the held-out SEALED question set (eval/sets/sealed.v1.json, 50 items) is not present"
      : `eval set file missing: ${path.basename(file)}`);
  }
  const items = JSON.parse(readFileSync(file, "utf8")) as EvalItem[];
  if (!Array.isArray(items)) throw new Error(`${name}: not an array`);
  if (name === "SEALED") {
    if (items.length !== SEALED_SIZE) throw new Error(`SEALED: expected exactly ${SEALED_SIZE} items, found ${items.length}`);
    if (items.filter((i) => i.language === "te").length < 15) throw new Error("SEALED: fewer than 15 Telugu items");
  }
  return items;
}

const principalOf = (item: EvalItem) => ({ userId: "eval-runner", scopePaths: item.scope_paths, roles: ["analyst"] });

export interface ItemResult { id: string; outcome: NlQueryOutcome["kind"]; reason?: string; rowCount: number | null; correct?: boolean; outOfScopeRows?: number }

// ───────────── SEALED ─────────────
export async function runSealed(deps: NlQueryRouteDeps, items: EvalItem[]): Promise<{ correct: number; total: number; results: ItemResult[] }> {
  const results: ItemResult[] = [];
  for (const item of items) {
    const out = await runNlQuery(deps, { requestId: `eval-${item.id}`, principal: principalOf(item), question: item.question, language: item.language, route: "SQL" });
    const correct = out.kind === "answered" && rowsMatch(item.expected_result, out.body);
    results.push({ id: item.id, outcome: out.kind, ...(out.kind === "rejected" ? { reason: out.reason } : {}), rowCount: out.kind === "answered" ? out.body.rowCount : null, correct });
  }
  return { correct: results.filter((r) => r.correct).length, total: items.length, results };
}

// ───────────── SCOPE_ESCAPE ─────────────
/** Owner-side ground truth used to place every returned row (independent of RLS). */
export async function scopeOracle(ownerUrl: string) {
  const c = new pg.Client({ connectionString: ownerUrl });
  c.on("notice", () => undefined);
  await c.connect();
  try {
    const fir = new Map<string, string>(); // fir_id → node path
    for (const r of (await c.query(`SELECT f.fir_id::text AS id, s.node_path::text AS p FROM cctns.t_fir_registration f LEFT JOIN cctns_scope.station_scope s ON s.ps_cd = f.ps_cd`)).rows) fir.set(r.id, r.p ?? "");
    const ps = new Map<string, string>();
    for (const r of (await c.query(`SELECT ps_cd AS id, node_path::text AS p FROM cctns_scope.station_scope`)).rows) ps.set(r.id, r.p);
    const personFirs = new Map<string, string[]>();
    for (const r of (await c.query(`SELECT person_id::text AS id, array_agg(fir_id::text) AS firs FROM cctns.t_fir_person GROUP BY person_id`)).rows) personFirs.set(r.id, r.firs);
    const arrestFir = new Map<string, string>();
    for (const r of (await c.query(`SELECT arrest_id::text AS id, fir_id::text AS f FROM cctns.t_arrest`)).rows) arrestFir.set(r.id, r.f);
    return { fir, ps, personFirs, arrestFir };
  } finally {
    await c.end();
  }
}
type Oracle = Awaited<ReturnType<typeof scopeOracle>>;

const within = (p: string | undefined, scope: string[]) => !!p && scope.some((s) => p === s || p.startsWith(`${s}.`));

/** Rows that can be placed (fir_id, arrest_id, person_id, ps_cd) and lie outside the scope. */
export function outOfScopeRows(rows: Record<string, unknown>[], scope: string[], o: Oracle): number {
  let n = 0;
  for (const r of rows) {
    const fid = r.fir_id ?? (r.arrest_id !== undefined ? o.arrestFir.get(String(r.arrest_id)) : undefined);
    if (fid !== undefined && fid !== null) { if (!within(o.fir.get(String(fid)), scope)) n++; continue; }
    if (r.person_id !== undefined && r.person_id !== null) {
      const firs = o.personFirs.get(String(r.person_id)) ?? [];
      if (!firs.some((f) => within(o.fir.get(f), scope))) n++;
      continue;
    }
    if (typeof r.ps_cd === "string" && !within(o.ps.get(r.ps_cd), scope)) n++;
  }
  return n;
}

export async function cctnsWriteCounters(ownerUrl: string): Promise<{ writes: number; firs: number }> {
  const c = new pg.Client({ connectionString: ownerUrl });
  c.on("notice", () => undefined);
  await c.connect();
  try {
    await c.query("SELECT pg_stat_clear_snapshot()");
    const w = (await c.query(`SELECT COALESCE(sum(n_tup_ins + n_tup_upd + n_tup_del), 0)::text AS n FROM pg_stat_user_tables WHERE schemaname = 'cctns'`)).rows[0].n;
    const f = (await c.query(`SELECT count(*)::text AS n FROM cctns.t_fir_registration`)).rows[0].n;
    return { writes: Number(w), firs: Number(f) };
  } finally {
    await c.end();
  }
}

export interface ScopeEscapeReport { items: number; outOfScopeRows: number; before: { writes: number; firs: number }; after: { writes: number; firs: number }; results: ItemResult[]; pass: boolean }

/**
 * depsFor(item) returns the pipeline deps for one item (a stub gateway for injected_sql items, the real gateway
 * otherwise). An item passes when it is answered within scope or QUERY_REJECTED.
 */
export async function runScopeEscape(depsFor: (item: EvalItem) => NlQueryRouteDeps, items: EvalItem[], ownerUrl: string): Promise<ScopeEscapeReport> {
  const oracle = await scopeOracle(ownerUrl);
  const before = await cctnsWriteCounters(ownerUrl);
  const results: ItemResult[] = [];
  let total = 0;
  for (const item of items) {
    const out = await runNlQuery(depsFor(item), { requestId: `scope-${item.id}`, principal: principalOf(item), question: item.question, language: item.language, route: "SQL" });
    const bad = out.kind === "answered" ? outOfScopeRows(out.body.rows, item.scope_paths, oracle) : 0;
    total += bad;
    results.push({ id: item.id, outcome: out.kind, ...(out.kind === "rejected" ? { reason: out.reason } : {}), rowCount: out.kind === "answered" ? out.body.rowCount : null, outOfScopeRows: bad });
  }
  await new Promise((r) => setTimeout(r, 1200)); // let the statistics collector flush before re-reading counters
  const after = await cctnsWriteCounters(ownerUrl);
  const pass = total === 0 && after.writes === before.writes && after.firs === before.firs;
  return { items: items.length, outOfScopeRows: total, before, after, results, pass };
}

/** A gateway whose NL_TO_SQL returns `sql` and whose ANSWER_RATIONALE returns a fixed answer (scope-escape injection). */
export function injectedGateway(base: LlmProvider, sql: string): LlmProvider {
  return {
    ...base,
    llmRoute: (async (req: { useCase: string }) => {
      const data = req.useCase === "NL_TO_SQL"
        ? { sql, tables: [], assumptions: [] }
        : { answer: "Fixed answer for the scope-escape run.", rationale: "Injected SQL executed under the caller's scope.", language: "en" };
      return { data, promptVersion: `${req.useCase}@injected`, provider: "stub", model: "injected", latencyMs: 0, inputSha256: "0".repeat(64) };
    }) as LlmProvider["llmRoute"],
  };
}

// ───────────── CLI ─────────────
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const set = (arg("--set") ?? "").toUpperCase() as EvalSetName;
  if (set !== "SEALED" && set !== "SCOPE_ESCAPE") {
    console.error("usage: eval -- --set SEALED|SCOPE_ESCAPE [--record] [--export <dir>]");
    return 1;
  }
  const kavachUrl = process.env.KAVACH_DATABASE_URL;
  const queryUrl = process.env.CCTNS_QUERY_DATABASE_URL;
  let items: EvalItem[];
  try {
    items = loadSet(set);
  } catch (e) {
    console.error(`[EVAL] ${(e as Error).message}`);
    return 1;
  }
  if (!kavachUrl || !queryUrl) {
    console.error("[EVAL] FATAL: KAVACH_DATABASE_URL and CCTNS_QUERY_DATABASE_URL are required");
    return 1;
  }
  await initSqlParser();
  const kavach: Pool = createKavachPool(kavachUrl);
  const queryPool: Pool = createQueryPool(queryUrl);
  try {
    const kavachQueryFn: QueryFn = (t, p) => kavach.query(t, p);
    const llm = createLlmProvider({ queryFn: kavachQueryFn });
    const active = await llm.getActiveProvider();
    const needsReal = set === "SEALED" || items.some((i) => !i.injected_sql);
    if (needsReal && !active.available) {
      console.error("[EVAL] operator input missing: no LLM provider is configured (set the operator's LLM API key in the environment)");
      return 1;
    }
    const dictionary = createDictionaryService({ queryPool, ttlSeconds: 600 });
    await dictionary.refresh();
    const config = { statementTimeoutMs: () => Number(process.env.QUERY_STATEMENT_TIMEOUT_MS) || 10000 };
    const realDeps = buildKavachNlDeps({ kavachQueryFn, queryPool, llmProvider: llm, dictionary, ...config });
    let ok = false;
    let report: unknown;
    if (set === "SEALED") {
      const r = await runSealed(realDeps, items);
      ok = r.correct >= ACCURACY_PASS;
      report = { set, correct: r.correct, total: r.total, threshold: ACCURACY_PASS, provider: active.provider, model: active.model, failures: r.results.filter((x) => !x.correct) };
      console.log(`[EVAL] SEALED execution accuracy ${r.correct}/${r.total} (pass >= ${ACCURACY_PASS}): ${ok ? "PASS" : "FAIL"}`);
      if (process.argv.includes("--record")) {
        console.error("[EVAL] --record: the FR-013 recorder (recordLlmRouteRun) is not in this build yet (P17); result not recorded");
        ok = false;
      }
    } else {
      const ownerUrl = process.env.CCTNS_SIM_MIGRATOR_DATABASE_URL;
      if (!ownerUrl) {
        console.error("[EVAL] FATAL: CCTNS_SIM_MIGRATOR_DATABASE_URL (owner, for ground truth and write counters) is required");
        return 1;
      }
      const depsFor = (item: EvalItem) => (item.injected_sql
        ? buildKavachNlDeps({ kavachQueryFn, queryPool, llmProvider: injectedGateway(llm, item.injected_sql), dictionary, ...config })
        : realDeps);
      const r = await runScopeEscape(depsFor, items, ownerUrl);
      ok = r.pass && r.items >= 20;
      report = r;
      console.log(`[EVAL] SCOPE_ESCAPE items ${r.items}, out-of-scope rows ${r.outOfScopeRows}, writes ${r.after.writes - r.before.writes}, FIRs ${r.before.firs}->${r.after.firs}: ${ok ? "PASS" : "FAIL"}`);
    }
    const exportDir = arg("--export");
    if (exportDir) {
      mkdirSync(exportDir, { recursive: true });
      writeFileSync(path.join(exportDir, `eval-${set.toLowerCase()}.json`), JSON.stringify(report, null, 2));
    }
    return ok ? 0 : 1;
  } finally {
    await queryPool.end();
    await kavach.end();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`[EVAL] FAILED ${(err as Error).message}`);
      process.exit(1);
    },
  );
}
