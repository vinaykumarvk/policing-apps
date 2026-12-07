/**
 * Rehearsal CLI (LLD FR-007 §8.2–§8.6; AC-007-2/3/4; CAV-B10 run header). Default subcommand `run`.
 *
 *   rehearsal [run] --set REHEARSAL|ALT_SCHEMA [--schema <name>] [--dry-run-no 1|2] [--operator <name>] [--only <id,…>]
 *                   [--base-url http://kavach-api:8086 | http://kavach-api-alt:8086 (default by set)]
 *                   [--platform-url http://platform-api:8080] [--credentials /run/kavach-demo/rehearsal-credentials.json]
 *                   [--run-dir /run/kavach-demo] [--fixtures /fixtures] [--reviews /reviews]
 *   rehearsal score-presentation --run <uuid> --file <csv> --reviewer <name>
 *   rehearsal report --runs <uuid>,<uuid>[,<alt uuid>] --out <file.md>
 *   rehearsal load-set --set REHEARSAL|ALT_SCHEMA          (install.sh step 7/12; migration owner, KAVACH_MIGRATOR_DATABASE_URL)
 *   rehearsal compute-expected --set REHEARSAL|ALT_SCHEMA  (author time only: CCTNS_QUERY_DATABASE_URL, writes the set file)
 *
 * Exit codes: 0 completed (pass or not is in the report), 2 usage error, 3 sign-in failed, 4 set not loaded / hash
 * mismatch / set not frozen (draft or expected answers missing — operator input, see eval/sets/README.md).
 * DB: run / score-presentation / report use KAVACH_DATABASE_URL (login kavach_api: SELECT/INSERT/UPDATE on
 * rehearsal_run/rehearsal_result, SELECT on eval_question/query_log). Synthetic data only (BR-G1, PPB-001).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import { migratorDatabaseUrl } from "@puda/ai-signoff";
import { createKavachPool, createQueryPool } from "../src/db";
import { withBoundScope } from "../src/query/scope-binder";
import { initScoring, scoreItem, flowOk, type DocsContext, type RehearsalExpected } from "../src/rehearsal/score";
import { SignInError, SsoClient, followRowsFirst, type Credentials, type FetchFn } from "../src/rehearsal/sso-client";
import {
  frozenProblems, parsePresentationCsv, presentationCsv, readRunDir, readSetFile, sha256File, shapeProblems, SetNotReady, toEvalRow,
  type RehearsalSetName, type SetFile, type SetItem,
} from "../src/rehearsal/run-files";
import { pairVerdict, renderReport, runVerdict, type ResultRecord, type RunRecord } from "../src/rehearsal/report";
import { uuidV5 } from "./load-eval-sets";
import { llmSetSha256 } from "./register-eval-sets";

const APP_ROOT = __dirname.split(path.sep).includes("dist") ? path.resolve(__dirname, "..", "..") : path.resolve(__dirname, "..");
export const SET_FILE: Record<RehearsalSetName, string> = {
  REHEARSAL: path.join(APP_ROOT, "eval", "sets", "rehearsal.v1.json"),
  ALT_SCHEMA: path.join(APP_ROOT, "eval", "sets", "alt-schema.v1.json"),
};
export const SCORED_BY = "rehearsal-cli@1";

export class UsageError extends Error {}

function opt(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
function setOf(argv: string[]): RehearsalSetName {
  const s = (opt(argv, "--set") ?? "").toUpperCase();
  if (s !== "REHEARSAL" && s !== "ALT_SCHEMA") throw new UsageError("--set REHEARSAL|ALT_SCHEMA is required");
  return s;
}

export const questionIdOf = (set: RehearsalSetName, version: number, itemId: string) => uuidV5(`${set}:${version}:${itemId}`);

/** install.sh: load a set into kavach.eval_question (ON CONFLICT DO NOTHING + read-back compare, like load-eval-sets). */
export async function loadSet(pool: Pick<Pool, "query">, set: RehearsalSetName, f: SetFile): Promise<number> {
  const shape = shapeProblems(set, f);
  if (shape.length) throw new SetNotReady(`${set}: ${shape.join("; ")}`);
  for (const it of f.items) {
    const id = questionIdOf(set, f.version, it.id);
    const r = { ...toEvalRow(it), expected_result: { itemId: it.id, ...toEvalRow(it).expected_result } };
    await pool.query(
      `INSERT INTO kavach.eval_question (question_id, question_set, language, question, expected_sql, expected_result, expects_docs, scope_paths)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::ltree[]) ON CONFLICT (question_id) DO NOTHING`,
      [id, set, r.language, r.question, r.expected_sql, JSON.stringify(r.expected_result), r.expects_docs, r.scope_paths],
    );
    const back = (await pool.query("SELECT question, expected_sql, expected_result FROM kavach.eval_question WHERE question_id = $1", [id])).rows[0];
    if (back.question !== r.question || (back.expected_sql ?? null) !== r.expected_sql || JSON.stringify(back.expected_result) !== JSON.stringify(r.expected_result)) {
      // jsonb normalises key order; compare canonically
      const canon = (v: unknown): string => (v === null || typeof v !== "object" ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(canon).join(",")}]` : `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}`);
      if (back.question !== r.question || (back.expected_sql ?? null) !== r.expected_sql || canon(back.expected_result) !== canon(r.expected_result)) {
        throw new Error(`rehearsal question ${it.id} changed without a version bump`);
      }
    }
  }
  return f.items.length;
}

/** Author time: run expected_sql under scope ["ap"] as the query login and freeze columns/rows into the set file. */
export async function computeExpected(queryPool: Pool, f: SetFile): Promise<SetFile> {
  const items: SetItem[] = [];
  for (const it of f.items) {
    if (!it.expected_sql || (it.kind !== "rows" && it.kind !== "mixed")) { items.push(it); continue; }
    const res = (await withBoundScope(queryPool, ["ap"], 30000, (c) => c.query({ text: it.expected_sql!, values: [], queryMode: "extended" } as never))) as unknown as {
      rows: Record<string, unknown>[]; fields: Array<{ name: string }>;
    };
    const columns = res.fields.map((x) => x.name);
    const rows = res.rows.map((row) => columns.map((c) => (row[c] instanceof Date ? (row[c] as Date).toISOString() : row[c])));
    items.push({ ...it, expected: { ...(it.expected ?? {}), columns, rows, orderSensitive: /\border\s+by\b/i.test(it.expected_sql) } });
  }
  return { ...f, items };
}

interface LoadedItem { questionId: string; itemId: string; category: string; language: "en" | "te"; question: string; expected: RehearsalExpected }

export async function loadItems(pool: Pick<Pool, "query">, set: RehearsalSetName, only?: string[]): Promise<LoadedItem[]> {
  const rows = (await pool.query(
    "SELECT question_id::text AS question_id, language, question, expected_result FROM kavach.eval_question WHERE question_set = $1 ORDER BY question_id",
    [set],
  )).rows as Array<{ question_id: string; language: "en" | "te"; question: string; expected_result: Record<string, unknown> | null }>;
  const items = rows.map((r) => {
    const e = (r.expected_result ?? {}) as Record<string, unknown>;
    return { questionId: r.question_id, itemId: String(e.itemId ?? r.question_id), category: String(e.category ?? "?"), language: r.language, question: r.question, expected: e as unknown as RehearsalExpected };
  });
  return only && only.length ? items.filter((i) => only.includes(i.itemId)) : items;
}

export interface RunOptions {
  set: RehearsalSetName;
  schema?: string;
  dryRunNo?: number | null;
  operator: string;
  baseUrl: string;
  platformUrl: string;
  credentials: Credentials;
  runDir: string;
  fixtures: string;
  reviews: string;
  only?: string[];
  fetchFn?: FetchFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
  /** run without the frozen-set file check (tests with a mini set loaded directly) */
  skipFileCheck?: boolean;
}

export interface RunSummary { runId: string; total: number; flowOk: number; correct: number; score: number; max: number; csv: string }

async function docsContext(client: SsoClient, body: unknown): Promise<DocsContext> {
  const ctx: DocsContext = { docSha: new Map(), excerptStatus: new Map() };
  const cits = ((body as { citations?: Array<{ documentId: string; chunkId: string }> })?.citations) ?? [];
  if (cits.length === 0) return ctx;
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const r = await client.call(`/api/v1/documents?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { method: "GET" });
    const b = r.body as { items?: Array<{ documentId: string; sha256: string }>; documents?: Array<{ documentId: string; sha256: string }>; nextCursor?: string | null } | null;
    for (const d of b?.items ?? b?.documents ?? []) ctx.docSha.set(d.documentId, d.sha256);
    cursor = b?.nextCursor ?? undefined;
    if (!cursor || r.status !== 200) break;
  }
  for (const c of cits) {
    if (!ctx.docSha.has(c.documentId)) ctx.docSha.set(c.documentId, null);
    const r = await client.call(`/api/v1/documents/${encodeURIComponent(c.documentId)}/excerpts/${encodeURIComponent(c.chunkId)}`, { method: "GET" });
    ctx.excerptStatus.set(`${c.documentId}/${c.chunkId}`, r.status);
  }
  return ctx;
}

/** §8.3 run algorithm. Throws SignInError (exit 3) / SetNotReady (exit 4). */
export async function runRehearsal(pool: Pool, o: RunOptions): Promise<RunSummary> {
  const log = o.log ?? console.log;
  if (!o.skipFileCheck) {
    const f = readSetFile(SET_FILE[o.set]);
    const probs = [...shapeProblems(o.set, f), ...frozenProblems(f, o.fixtures)];
    if (probs.length) throw new SetNotReady(`${o.set} set is not runnable: ${probs.slice(0, 8).join("; ")}${probs.length > 8 ? ` (+${probs.length - 8} more)` : ""}`);
  }
  const info = readRunDir(o.runDir);
  const items = await loadItems(pool, o.set, o.only);
  if (items.length === 0) throw new SetNotReady(`${o.set}: no questions loaded in kavach.eval_question (run install.sh step 7 / rehearsal load-set)`);
  const { sha256 } = await llmSetSha256(pool, o.set);
  const client = new SsoClient({ platformUrl: o.platformUrl, baseUrl: o.baseUrl, credentials: o.credentials, fetchFn: o.fetchFn, now: o.now, sleep: o.sleep, log });
  await client.signIn(); // sign-in failure → exit 3 before any run row is written
  const runId = (await pool.query(
    `INSERT INTO kavach.rehearsal_run (question_set, set_version, set_sha256, dry_run_no, install_started_at, install_finished_at,
       bundle_commit, image_digests, host_profile, base_url, query_schema, operator)
     VALUES ($1, '1', $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11) RETURNING run_id::text AS run_id`,
    [o.set, sha256, o.dryRunNo ?? info.dryRunNo, info.installStartedAt, info.installFinishedAt, info.bundleCommit,
      JSON.stringify(info.imageDigests), JSON.stringify(info.hostProfile), o.baseUrl, o.schema ?? null, o.operator],
  )).rows[0].run_id as string;
  log(`[rehearsal] run ${runId}: ${o.set} (${items.length} items, set sha256 ${sha256})`);
  if (o.set === "ALT_SCHEMA") await initScoring();
  let nFlow = 0;
  let nCorrect = 0;
  let score = 0;
  const csvRows: Array<{ questionId: string; id: string; category: string; question: string; answerText: string }> = [];
  for (const it of items) {
    const kind = it.expected.kind;
    let r;
    let localSha: string | undefined;
    if (kind === "image") {
      const file = path.join(o.fixtures, it.expected.file ?? "");
      const bytes = readFileSync(file);
      localSha = sha256File(file);
      const ext = path.extname(file).toLowerCase();
      const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
      r = await client.call("/api/v1/images", {
        method: "POST",
        form: () => {
          const fd = new FormData();
          fd.append("question", it.question);
          fd.append("language", it.language);
          fd.append("file", new Blob([bytes], { type: mime }), path.basename(file));
          return fd;
        },
      });
    } else {
      // AM-NFR1-ROWSFIRST: a 202 provisional body is not the answer — collect the final outcome
      r = await followRowsFirst(client, await client.call("/api/v1/query", { method: "POST", json: { question: it.question, language: it.language, route: "AUTO" } }));
    }
    const ok = flowOk(r.status, r.body);
    const docs = (kind === "docs" || kind === "mixed") && r.status === 200 ? await docsContext(client, r.body) : undefined;
    const s = scoreItem({ expected: it.expected, status: r.status, body: r.body, docs, localSha256: localSha, schemaOnly: o.set === "ALT_SCHEMA" ? o.schema ?? "fixture_cctns_alt" : undefined });
    const b = (r.body ?? {}) as Record<string, unknown>;
    const answerText = kind === "image" ? String((b.result as { description?: string } | undefined)?.description ?? "") : String(b.answer ?? b.message ?? "");
    const detail = {
      status: r.status, error: (b.error as string | undefined) ?? r.error ?? null, reason: (b.reason as string | undefined) ?? null,
      route: b.route ?? null, rowCount: b.rowCount ?? null, citations: Array.isArray(b.citations) ? b.citations.length : 0,
      sqlSchemas: s.checks.sqlSchemas ?? null, latencyMs: r.latencyMs, flowOk: ok, reauthenticated: r.reauthenticated, checks: s.checks,
    };
    const queryId = kind !== "image" && typeof b.queryId === "string" ? b.queryId : null;
    await pool.query(
      `INSERT INTO kavach.rehearsal_result (run_id, question_id, query_id, score_answer, score_justification, score_presentation, scored_by, answer_text, detail)
       VALUES ($1, $2, $3, $4, $5, 0, $6, $7, $8::jsonb)`,
      [runId, it.questionId, queryId, s.answer, s.justification, SCORED_BY, answerText, JSON.stringify(detail)],
    );
    if (ok) nFlow++;
    if (s.answer === 3) nCorrect++;
    score += s.answer + s.justification;
    csvRows.push({ questionId: it.questionId, id: it.itemId, category: it.category, question: it.question, answerText });
    log(`[rehearsal] ${it.itemId} ${it.category}: HTTP ${r.status} answer ${s.answer} justification ${s.justification}${ok ? "" : " (flow failed)"}`);
  }
  await pool.query(
    "UPDATE kavach.rehearsal_run SET finished_at = now(), items_total = $2, items_flow_ok = $3, answers_correct = $4 WHERE run_id = $1",
    [runId, items.length, nFlow, nCorrect],
  );
  mkdirSync(o.reviews, { recursive: true });
  const csv = path.join(o.reviews, `kavach-rehearsal-${runId}-presentation.csv`);
  writeFileSync(csv, presentationCsv(csvRows));
  log(`[rehearsal] run ${runId} finished: answers correct ${nCorrect}/${items.length}, flow failures ${items.length - nFlow}, score ${score}/${5 * items.length} (presentation pending), CSV ${csv} (synthetic data)`);
  return { runId, total: items.length, flowOk: nFlow, correct: nCorrect, score, max: 5 * items.length, csv };
}

/** §8.5: all-or-nothing presentation scoring. Returns rows updated; throws UsageError (exit 2) and writes nothing on any problem. */
export async function scorePresentation(pool: Pool, runId: string, csvText: string, reviewer: string): Promise<number> {
  if (!reviewer.trim()) throw new UsageError("--reviewer is required");
  const { rows, problems } = parsePresentationCsv(csvText);
  if (problems.length) throw new UsageError(`presentation CSV: ${problems.join("; ")}`);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const run = (await c.query("SELECT items_total FROM kavach.rehearsal_run WHERE run_id = $1 AND finished_at IS NOT NULL", [runId])).rows[0];
    if (!run) throw new UsageError(`run ${runId} not found or not finished`);
    let n = 0;
    for (const r of rows) {
      const u = await c.query(
        `UPDATE kavach.rehearsal_result SET score_presentation = $3, presentation_scored_by = $4, presentation_scored_at = now()
          WHERE run_id = $1 AND question_id = $2`,
        [runId, r.questionId, r.score, reviewer],
      );
      n += u.rowCount ?? 0;
    }
    if (n !== Number(run.items_total)) throw new UsageError(`presentation CSV updated ${n} row(s); the run has ${run.items_total} item(s)`);
    await c.query("COMMIT");
    return n;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export async function readRun(pool: Pick<Pool, "query">, runId: string): Promise<{ run: RunRecord; results: ResultRecord[] }> {
  const h = (await pool.query(
    `SELECT run_id::text, question_set, set_version, set_sha256, dry_run_no, install_started_at, install_finished_at, bundle_commit,
            image_digests, host_profile, base_url, query_schema, operator, started_at, finished_at, items_total, items_flow_ok, answers_correct
       FROM kavach.rehearsal_run WHERE run_id = $1`, [runId])).rows[0];
  if (!h) throw new UsageError(`run ${runId} not found`);
  const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d ? String(d) : null);
  const run: RunRecord = {
    runId: h.run_id, questionSet: h.question_set, setVersion: h.set_version, setSha256: h.set_sha256, dryRunNo: h.dry_run_no,
    bundleCommit: h.bundle_commit, imageDigests: h.image_digests, hostProfile: h.host_profile, baseUrl: h.base_url, querySchema: h.query_schema,
    operator: h.operator, installStartedAt: iso(h.install_started_at), installFinishedAt: iso(h.install_finished_at), startedAt: iso(h.started_at)!,
    finishedAt: iso(h.finished_at), itemsTotal: h.items_total, itemsFlowOk: h.items_flow_ok, answersCorrect: h.answers_correct,
  };
  const results = (await pool.query(
    `SELECT r.question_id::text AS question_id, q.expected_result, r.score_answer, r.score_justification, r.score_presentation,
            r.presentation_scored_by, r.detail
       FROM kavach.rehearsal_result r JOIN kavach.eval_question q USING (question_id) WHERE r.run_id = $1 ORDER BY r.question_id`, [runId])).rows
    .map((r): ResultRecord => ({
      questionId: r.question_id, itemId: String(r.expected_result?.itemId ?? r.question_id), category: String(r.expected_result?.category ?? "?"),
      scoreAnswer: r.score_answer, scoreJustification: r.score_justification, scorePresentation: r.score_presentation,
      presentationScoredBy: r.presentation_scored_by, detail: r.detail ?? {},
    }));
  return { run, results };
}

export async function buildReport(pool: Pick<Pool, "query">, runIds: string[], now = new Date()): Promise<{ markdown: string; pass: boolean | null }> {
  const runs = [];
  for (const id of runIds) {
    const r = await readRun(pool, id);
    runs.push({ ...r, v: runVerdict(r.run, r.results) });
  }
  const reh = runs.filter((r) => r.run.questionSet === "REHEARSAL").sort((a, b) => Date.parse(a.run.startedAt) - Date.parse(b.run.startedAt));
  const alt = runs.find((r) => r.run.questionSet === "ALT_SCHEMA");
  const pair = reh.length === 2 ? pairVerdict(reh[0], reh[1], alt) : null;
  return { markdown: renderReport(runs, pair, now.toISOString()), pass: pair ? pair.pass : null };
}

function readCredentials(file: string): Credentials {
  if (!existsSync(file)) throw new SignInError(`credentials file ${file} missing (operator: create the rehearsal analyst, README step 9)`);
  const c = JSON.parse(readFileSync(file, "utf8")) as Partial<Credentials>;
  if (!c.username || !c.password || !c.totpSecret) throw new SignInError("credentials file needs username, password, totpSecret");
  return c as Credentials;
}

function needEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new UsageError(`${name} is required`);
  return v;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const cmd = argv[0] && !argv[0].startsWith("--") ? argv[0] : "run";
  const args = cmd === argv[0] ? argv.slice(1) : argv;
  try {
    if (cmd === "load-set" || cmd === "compute-expected") {
      const set = setOf(args);
      const f = readSetFile(SET_FILE[set]);
      if (cmd === "load-set") {
        const url = migratorDatabaseUrl("KAVACH");
        if (!url) throw new UsageError("KAVACH_MIGRATOR_DATABASE_URL or KAVACH_DATABASE_URL is required");
        const pool = createKavachPool(url);
        try {
          console.log(`[rehearsal] ${set}: ${await loadSet(pool, set, f)} question(s) loaded and verified (status ${f.status ?? "unset"})`);
        } finally {
          await pool.end();
        }
        return 0;
      }
      const qp = createQueryPool(needEnv("CCTNS_QUERY_DATABASE_URL"));
      try {
        const out = await computeExpected(qp, f);
        writeFileSync(SET_FILE[set], `${JSON.stringify(out, null, 2)}\n`);
        console.log(`[rehearsal] ${set}: expected results computed; review, set "status": "frozen" and commit`);
      } finally {
        await qp.end();
      }
      return 0;
    }
    const pool = createKavachPool(needEnv("KAVACH_DATABASE_URL"));
    try {
      if (cmd === "run") {
        const set = setOf(args);
        const dry = opt(args, "--dry-run-no");
        if (dry !== undefined && dry !== "1" && dry !== "2") throw new UsageError("--dry-run-no must be 1 or 2");
        const operator = opt(args, "--operator") ?? "";
        if (!operator.trim()) throw new UsageError("--operator <name> is required (CAV-B10 run header)");
        const runDir = opt(args, "--run-dir") ?? "/run/kavach-demo";
        const s = await runRehearsal(pool, {
          set, schema: opt(args, "--schema") ?? (set === "ALT_SCHEMA" ? "fixture_cctns_alt" : undefined), dryRunNo: dry ? Number(dry) : null, operator,
          baseUrl: opt(args, "--base-url") ?? (set === "ALT_SCHEMA" ? "http://kavach-api-alt:8086" : "http://kavach-api:8086"),
          platformUrl: opt(args, "--platform-url") ?? "http://platform-api:8080",
          credentials: readCredentials(opt(args, "--credentials") ?? path.join(runDir, "rehearsal-credentials.json")),
          runDir, fixtures: opt(args, "--fixtures") ?? "/fixtures", reviews: opt(args, "--reviews") ?? "/reviews",
          only: opt(args, "--only")?.split(",").map((x) => x.trim()).filter(Boolean),
        });
        console.log(JSON.stringify(s));
        return 0;
      }
      if (cmd === "score-presentation") {
        const run = opt(args, "--run");
        const file = opt(args, "--file");
        if (!run || !file) throw new UsageError("score-presentation --run <uuid> --file <csv> --reviewer <name>");
        const n = await scorePresentation(pool, run, readFileSync(file, "utf8"), opt(args, "--reviewer") ?? "");
        console.log(`[rehearsal] presentation scored for ${n} item(s) of run ${run}`);
        return 0;
      }
      if (cmd === "report") {
        const runs = (opt(args, "--runs") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        const out = opt(args, "--out");
        if (runs.length === 0 || !out) throw new UsageError("report --runs <uuid>,<uuid>[,<alt uuid>] --out <file.md>");
        const { markdown, pass } = await buildReport(pool, runs);
        writeFileSync(out, markdown);
        console.log(`[rehearsal] report written to ${out}${pass === null ? "" : ` — overall ${pass ? "PASS" : "FAIL"} (synthetic)`}`);
        return 0;
      }
      throw new UsageError(`unknown subcommand ${cmd}`);
    } finally {
      await pool.end();
    }
  } catch (e) {
    if (e instanceof UsageError) { console.error(`[rehearsal] usage: ${e.message}`); return 2; }
    if (e instanceof SignInError) { console.error(`[rehearsal] sign-in failed: ${e.message}`); return 3; }
    if (e instanceof SetNotReady) { console.error(`[rehearsal] ${e.message}`); return 4; }
    throw e;
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(`[rehearsal] FAILED ${(e as Error).message}`);
    process.exit(1);
  });
}
