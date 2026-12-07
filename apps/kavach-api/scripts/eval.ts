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
 *
 * P14 (LLD FR-005 §9.2, FR-006 §8):
 *   --set MIXED     TS-FR005-ACC-01: the operator's MIXED set (eval/sets/mixed.v1.json, 10 items) over the ingested
 *                   D-DOCS corpus (exit 3 "ERROR: corpus empty" otherwise); exit 0 ⇔ 10/10 pass AND route accuracy
 *                   ≥ 0.90 (THR-FR005-MIXED, AMB-05) AND the retrieval-down check holds. Real gateway (operator key).
 *   --set IMAGES10 --export docs/reviews/   TS-FR006-HUMAN-01: analyses the operator's 10 review images
 *                   (docs/tests/fixtures/images/manifest.json) and writes kavach-image-review-<date>.md with empty
 *                   reviewer cells (IMAGE_POLICY must be testing; MINIO_* + PII_ENCRYPTION_KEY from the environment).
 *
 * P17 (LLD FR-013 §5.5): --record stores the SEALED execution accuracy (NL_TO_SQL, EXECUTION_ACCURACY) or the MIXED
 *                   both-cited ratio (HYBRID_ROUTER, MIXED_BOTH_CITED) as an evaluation_run of the route's active prompt
 *                   version via recordLlmRouteRun (needs the llm-sealed / llm-mixed sets: scripts/register-eval-sets.ts).
 *                   A result that cannot be recorded fails the command; nothing is recorded when the suite cannot run
 *                   (missing set file, DB URL or LLM key → exit 1 before any LLM call).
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
import { buildHybridHooks } from "../src/query/hybrid";
import { embeddingDown, retrievalDownCheck, routeAccuracy, runMixed, ROUTE_ACCURACY_PASS, MIXED_SIZE, validateMixedSet, type MixedItem } from "../src/evaluation/mixed";
import { IMAGES10_SIZE, loadImages10Manifest, readEntryImage, renderReview, type ReviewItem } from "../src/evaluation/images10";
import { analyseImage } from "../src/images/analyse";
import { parseImagePolicy } from "../src/images/policy";
import { createObjectStore } from "../src/storage/object-store";
import { fieldEncryptionKeyProblem } from "@puda/api-core";
import { userInfo } from "node:os";
import { recordLlmRouteRun, type RecordInput } from "../src/evaluation/llm-route-recorder";
import { toEvalRow, type SetFile } from "../src/rehearsal/run-files";

export type EvalSetName = "SEALED" | "SCOPE_ESCAPE" | "MIXED";
export type EvalCliSet = EvalSetName | "IMAGES10";
export interface EvalItem {
  id: string; language: "en" | "te"; question: string; expected_sql: string | null; expected_result: ExpectedResult | null;
  expects_docs: boolean; scope_paths: string[]; injected_sql?: string;
}

export const SET_FILES: Record<EvalSetName, string> = {
  SEALED: path.join(APP_ROOT, "eval", "sets", "sealed.v1.json"),
  SCOPE_ESCAPE: path.join(APP_ROOT, "eval", "sets", "scope-escape.v1.json"),
  MIXED: path.join(APP_ROOT, "eval", "sets", "mixed.v1.json"),
};
/** REHEARSAL set (LLD FR-007): its category DOCS items join the AMB-05 route-accuracy population when present. */
export const REHEARSAL_FILE = path.join(APP_ROOT, "eval", "sets", "rehearsal.v1.json");
export const IMAGES10_MANIFEST = path.resolve(APP_ROOT, "..", "..", "docs", "tests", "fixtures", "images", "manifest.json");

/**
 * --export <dir> is resolved against the directory npm was started from (INIT_CWD), not apps/kavach-api, so
 * `npm --workspace apps/kavach-api run eval -- --set IMAGES10 --export docs/reviews/` from the repo root writes
 * docs/reviews/ where P14-X3 looks (kits README inconsistency 1).
 */
export function resolveExportDir(dir: string, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  return path.resolve(env.INIT_CWD || cwd, dir);
}

/** A file name that does not overwrite an earlier export of the same date: base.md, base-2.md, base-3.md … */
export function nonClobberingPath(dir: string, base: string, ext: string, exists: (p: string) => boolean = existsSync): string {
  let out = path.join(dir, `${base}${ext}`);
  for (let n = 2; exists(out); n++) out = path.join(dir, `${base}-${n}${ext}`);
  return out;
}
export const ACCURACY_PASS = 45;
export const SEALED_SIZE = 50;

export class OperatorInputMissing extends Error {
  constructor(message: string) { super(message); this.name = "OperatorInputMissing"; }
}

export function loadSet(name: EvalSetName, file = SET_FILES[name]): EvalItem[] {
  if (!existsSync(file)) {
    throw new OperatorInputMissing(name === "SEALED"
      ? "operator input missing: the held-out SEALED question set (eval/sets/sealed.v1.json, 50 items) is not present"
      : name === "MIXED"
        ? `operator input missing: the MIXED question set (eval/sets/mixed.v1.json, ${MIXED_SIZE} items over the D-DOCS corpus) is not present`
        : `eval set file missing: ${path.basename(file)}`);
  }
  const items = JSON.parse(readFileSync(file, "utf8")) as EvalItem[];
  if (!Array.isArray(items)) throw new Error(`${name}: not an array`);
  if (name === "MIXED") validateMixedSet(items as unknown as MixedItem[]);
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

// ───────────── --record (LLD FR-013 §5.5; AC-004-4, AC-005-4) ─────────────
/** Active prompt version(s) of the route, e.g. "v3" or "HYBRID_ROUTER@v1+DOCS_ANSWER@v1" (model_version.version). */
export async function activePromptVersion(kavach: Pick<Pool, "query">, useCases: string[]): Promise<string> {
  const parts: string[] = [];
  for (const uc of useCases) {
    const r = await kavach.query(`SELECT max(version)::int AS v FROM llm_system_prompt WHERE use_case = $1 AND is_active`, [uc]);
    const v = r.rows[0]?.v;
    if (v === null || v === undefined) throw new Error(`no active prompt for ${uc} (run sync-prompts)`);
    parts.push(useCases.length === 1 ? `v${v}` : `${uc}@v${v}`);
  }
  return parts.join("+");
}

/**
 * Stores the measured ratio through recordLlmRouteRun (triggered_by `--triggered-by <id>`, default "cli:<os user>").
 * The recorder inserts the route's model_version and moves its status through kavach.complete_evaluation_run; the
 * runtime login kavach_api holds no INSERT/UPDATE on kavach.model_version (schema-roles.sql), so the recorder connects
 * with KAVACH_MIGRATOR_DATABASE_URL when set, else KAVACH_DATABASE_URL (which then fails with a permission error —
 * reported, never faked). Returns null (and prints why) on failure.
 */
async function recordResult(input: Omit<RecordInput, "triggeredBy">): Promise<{ evalRunId: string; passed: boolean } | null> {
  const url = process.env.KAVACH_MIGRATOR_DATABASE_URL || process.env.KAVACH_DATABASE_URL;
  if (!url) {
    console.error("[EVAL] --record: KAVACH_MIGRATOR_DATABASE_URL (or KAVACH_DATABASE_URL) is required");
    return null;
  }
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const triggeredBy = arg("--triggered-by") ?? `cli:${userInfo().username}`;
    const r = await recordLlmRouteRun(pool, { ...input, triggeredBy });
    console.log(`[EVAL] recorded ${input.modelName} ${input.promptVersion} ${input.metric}=${input.value.toFixed(5)} as evaluation run ${r.evalRunId}: passed=${r.passed} transitions=[${r.transitions.join(",")}] (${r.statusBefore} -> ${r.statusAfter})`);
    return r;
  } catch (e) {
    const m = (e as Error).message;
    console.error(`[EVAL] --record failed: ${m}${m.startsWith("evaluation set missing") ? " (register the LLM sets with scripts/register-eval-sets.ts first)" : ""}`);
    return null;
  } finally {
    await pool.end();
  }
}

// ───────────── CLI ─────────────
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const set = (arg("--set") ?? "").toUpperCase() as EvalCliSet;
  if (set === "IMAGES10") return runImages10Cli();
  if (set !== "SEALED" && set !== "SCOPE_ESCAPE" && set !== "MIXED") {
    console.error("usage: eval -- --set SEALED|SCOPE_ESCAPE|MIXED|IMAGES10 [--record] [--export <dir>]");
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
    const hybridFor = (l: LlmProvider) => buildHybridHooks({ kavachPool: kavach, llm: l, dictionary: () => dictionary.get() });
    const realDeps = buildKavachNlDeps({ kavachQueryFn, queryPool, llmProvider: llm, dictionary, ...config, ...(set === "MIXED" ? { hybrid: hybridFor(llm) } : {}) });
    let ok = false;
    let report: unknown;
    if (set === "MIXED") {
      const docs = Number((await kavach.query("SELECT count(*)::int AS n FROM kavach.document")).rows[0].n);
      if (docs === 0) {
        console.error("[EVAL] ERROR: corpus empty (ingest the licensed public D-DOCS corpus with ingest-corpus first)");
        return 3;
      }
      const r = await runMixed(realDeps, kavach, items as unknown as MixedItem[]);
      // AMB-05 population: SEALED (SQL) + MIXED (BOTH) + REHEARSAL items of category DOCS (DOCS)
      const population: EvalItem[] = [...items];
      const included: string[] = ["MIXED"];
      for (const [name, file, filter] of [
        ["SEALED", SET_FILES.SEALED, () => true],
        ["REHEARSAL(DOCS)", REHEARSAL_FILE, (i: EvalItem) => (i.expected_result as { category?: string } | null)?.category === "DOCS"],
      ] as Array<[string, string, (i: EvalItem) => boolean]>) {
        if (existsSync(file)) {
          // the REHEARSAL file is the LLD FR-007 §8.1 object {version, items:[…]} (mapped like load-set); SEALED is an EvalItem[]
          const parsed = JSON.parse(readFileSync(file, "utf8")) as EvalItem[] | SetFile;
          const asItems: EvalItem[] = Array.isArray(parsed)
            ? parsed
            : parsed.items.map((it) => ({ id: it.id, ...toEvalRow(it) }) as unknown as EvalItem);
          population.push(...asItems.filter(filter));
          included.push(name);
        } else {
          console.error(`[EVAL] route accuracy: ${name} set not present (${path.basename(file)}) — not in the population`);
        }
      }
      const acc = await routeAccuracy(realDeps, population);
      const down = await retrievalDownCheck(buildKavachNlDeps({ kavachQueryFn, queryPool, llmProvider: llm, dictionary, ...config, hybrid: hybridFor(embeddingDown(llm)) }), items[0] as unknown as MixedItem);
      const sealedIncluded = included.includes("SEALED");
      ok = r.passes === MIXED_SIZE && acc.accuracy >= ROUTE_ACCURACY_PASS && down.bothNotice && down.docs503 && sealedIncluded;
      report = { set, passes: r.passes, total: items.length, routeAccuracy: acc.accuracy, routeTotal: acc.total, routeSets: included, misses: acc.misses, retrievalDown: down, provider: active.provider, model: active.model, failures: r.results.filter((x) => !x.pass) };
      console.log(`[EVAL] MIXED ${r.passes}/${items.length} (pass = ${MIXED_SIZE}/${MIXED_SIZE}); route accuracy ${(acc.accuracy * 100).toFixed(1)} % over ${acc.total} questions [${included.join(" + ")}] (pass >= ${ROUTE_ACCURACY_PASS * 100} %); retrieval-down BOTH notice ${down.bothNotice}, DOCS 503 ${down.docs503}: ${ok ? "PASS" : "FAIL"}`);
      if (!sealedIncluded) console.error("[EVAL] operator input missing: SEALED set needed for the AMB-05 route-accuracy population");
      for (const f of r.results.filter((x) => !x.pass)) console.log(`[EVAL]   ${f.id}: ${f.reason}`);
      if (process.argv.includes("--record")) {
        const version = await activePromptVersion(kavach, ["HYBRID_ROUTER", "DOCS_ANSWER"]);
        const rec = await recordResult({
          modelName: "HYBRID_ROUTER", promptVersion: version, metric: "MIXED_BOTH_CITED", value: r.passes / items.length,
          failureModes: r.results.filter((x) => !x.pass).map((x) => `${x.id}: ${x.reason}`),
          method: `TS-FR005-ACC-01: ${items.length} MIXED questions through the hybrid pipeline (route BOTH, SQL fact + document citation) with ${active.provider}/${active.model}; route accuracy ${(acc.accuracy * 100).toFixed(1)} % over ${acc.total} questions.`,
        });
        if (!rec) ok = false;
      }
    } else if (set === "SEALED") {
      const r = await runSealed(realDeps, items);
      ok = r.correct >= ACCURACY_PASS;
      report = { set, correct: r.correct, total: r.total, threshold: ACCURACY_PASS, provider: active.provider, model: active.model, failures: r.results.filter((x) => !x.correct) };
      console.log(`[EVAL] SEALED execution accuracy ${r.correct}/${r.total} (pass >= ${ACCURACY_PASS}): ${ok ? "PASS" : "FAIL"}`);
      if (process.argv.includes("--record")) {
        const version = await activePromptVersion(kavach, ["NL_TO_SQL"]);
        const rec = await recordResult({
          modelName: "NL_TO_SQL", promptVersion: version, metric: "EXECUTION_ACCURACY", value: r.correct / r.total,
          failureModes: r.results.filter((x) => !x.correct).map((x) => `${x.id}: ${x.outcome}${x.reason ? ` (${x.reason})` : ""}`),
          method: `TS-FR004-ACC-01: execution accuracy over the ${r.total} SEALED questions (route SQL, rows compared with expected_result) with ${active.provider}/${active.model}.`,
        });
        if (!rec) ok = false;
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
    const exportArg = arg("--export");
    const exportDir = exportArg ? resolveExportDir(exportArg) : undefined;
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

// ───────────── IMAGES10 (human gate) ─────────────
async function runImages10Cli(): Promise<number> {
  const exportArg = arg("--export");
  if (!exportArg) {
    console.error("usage: eval -- --set IMAGES10 --export docs/reviews/   (relative to the directory npm was run from)");
    return 1;
  }
  const exportDir = resolveExportDir(exportArg);
  if (!existsSync(IMAGES10_MANIFEST)) {
    console.error(`[EVAL] operator input missing: the ${IMAGES10_SIZE} review images and docs/tests/fixtures/images/manifest.json are not present`);
    return 1;
  }
  let policy: "testing" | "restricted";
  try {
    policy = parseImagePolicy(process.env.IMAGE_POLICY);
  } catch (e) {
    console.error(`[EVAL] ${(e as Error).message}`);
    return 1;
  }
  if (policy !== "testing") {
    console.error("[EVAL] IMAGE_POLICY=restricted refuses every image (AMB-08): IMAGES10 needs IMAGE_POLICY=testing");
    return 1;
  }
  const keyProblem = fieldEncryptionKeyProblem();
  if (keyProblem) {
    console.error(`[EVAL] ${keyProblem}`);
    return 1;
  }
  const kavachUrl = process.env.KAVACH_DATABASE_URL;
  if (!kavachUrl) {
    console.error("[EVAL] FATAL: KAVACH_DATABASE_URL is required");
    return 1;
  }
  const { dir, entries } = loadImages10Manifest(IMAGES10_MANIFEST);
  const kavach = createKavachPool(kavachUrl);
  try {
    const llm = createLlmProvider({ queryFn: (t, p) => kavach.query(t, p) });
    if (!(await llm.getActiveProvider()).available) {
      console.error("[EVAL] operator input missing: no LLM provider is configured (set the operator's LLM API key in the environment)");
      return 1;
    }
    const store = createObjectStore();
    const items: ReviewItem[] = [];
    let model = "";
    let promptVersion = "";
    for (const [i, e] of entries.entries()) {
      const img = readEntryImage(dir, e);
      const a = await analyseImage({ kavachPool: kavach, store, llm, policy, now: () => new Date() }, {
        principal: { userId: "eval-runner", scopePaths: ["ap"], roles: ["analyst"] }, requestId: `eval-images10-${i + 1}`,
        bytes: img.bytes, mimeType: img.mimeType, ext: img.ext, question: e.question ?? null, language: e.language, provenanceNote: "IMAGES10 review image",
      });
      model = a.visionModel;
      promptVersion = a.promptVersion;
      const { visionMs: _v, provider: _p, promptVersion: _pv, ...dto } = a;
      items.push({ entry: e, analysis: dto });
      console.log(`[EVAL] IMAGES10 ${i + 1}/${entries.length} ${e.file} analysed`);
    }
    const date = new Date().toISOString().slice(0, 10);
    mkdirSync(exportDir, { recursive: true });
    // never overwrite an earlier review of the same (UTC) date (kits README inconsistency 2)
    const out = nonClobberingPath(exportDir, `kavach-image-review-${date}`, ".md");
    writeFileSync(out, renderReview(items, { model, promptVersion, date }));
    console.log(`[EVAL] IMAGES10 review export written: ${out} — the reviewer records factual errors, name and date (THR-FR006-REVIEW)`);
    return 0;
  } finally {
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
