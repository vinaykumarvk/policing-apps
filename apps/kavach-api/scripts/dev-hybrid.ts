/**
 * Developer measurement for the hybrid path (RB-P17-STABILITY, AM-RBP17, AM-NFR1-PAR). NOT an acceptance oracle: it runs
 * executor-authored development sets — default eval/sets/dev-hybrid.v1.json (REHEARSAL file shape, LLD FR-007 §8.1;
 * category MIXED, kind "mixed"), or any REHEARSAL-shaped file (e.g. rehearsal.v1.json) — through the ONE pipeline
 * (runNlQuery + the KAVACH hook bundle + the hybrid hooks), exactly as scripts/eval.ts runs MIXED, and prints per-item
 * and summary numbers:
 *   cited        ≥ 1 citation in the response;
 *   docCited     ≥ 1 cited chunk belongs to a document whose sha256 ∈ expected.documents;
 *   rowsOk       rowsMatch(expected columns/rows, response rows); when the item has no frozen expected rows but an
 *                expected_sql, the expected rows are computed once by running expected_sql through the same scoped
 *                executor and principal (developer convenience only — never an oracle);
 *   outcome      answered / rejected / unavailable …; route as decided;
 *   latency      total and per step (ms), p50 / p95 over answered items, overall and by decided route;
 *   llmCalls     generative gateway calls per question by use case (aborted ones counted separately) and embeddings;
 *   hedges       AM-NFR1-HEDGE: hedges fired / won per use case and generative HTTP sends (original attempts, retries,
 *                repair rounds and hedges) — the extra provider load. LLM_HEDGE_ENABLED=false turns hedging off.
 *   npx tsx scripts/dev-hybrid.ts [--set <file>[,<file>…]] [--runs N] [--route AUTO|BOTH] [--only id,id]
 *                                 [--concurrency N] [--sequential] [--out <json>]
 * --concurrency N runs N questions at a time (a closed-loop load of N users; NFR-1 uses 10). --sequential turns the
 * AM-NFR1-PAR parallel hybrid execution off (deps.parallelHybrid = false) for a before/after comparison.
 * AM-NFR1-ROWSFIRST (proposed): KAVACH_ROWS_FIRST=true (or --rows-first) turns rows-first on (deps.rowsFirst); SQL-route
 * questions then report rowsReadyMs (EXECUTE done → the 202 provisional body) besides the full-answer ms. With it off,
 * rows reach the caller with the answer, so rows-ready = full answer. The summary prints sqlRowsReadyMs and
 * sqlFullAnswerMs (p50 / p90 / p95) either way, plus the rationale failures observed after rows were sent.
 * Image items are skipped. Env as scripts/eval.ts (KAVACH_DATABASE_URL, CCTNS_QUERY_DATABASE_URL, the operator's LLM key
 * from the environment). It never reads the SEALED or MIXED sets: such a file name is refused before it is opened.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { createLlmProvider, runNlQuery, type NlQueryRouteDeps, type QueryFn } from "@puda/api-core";
import { createKavachPool, createQueryPool } from "../src/db";
import { createDictionaryService } from "../src/query/dictionary";
import { APP_ROOT, buildKavachNlDeps } from "../src/query/kavach-nl-deps";
import { initSqlParser } from "../src/query/sql-validator";
import { buildHybridHooks } from "../src/query/hybrid";
import { rowsMatch, type ExpectedResult } from "../src/evaluation/row-compare";
import { readSetFile, type SetItem } from "../src/rehearsal/run-files";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const p5095 = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95) });
const p509095 = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 50), p90: pct(xs, 90), p95: pct(xs, 95) });

/** The oracle sets are never read by a developer tool (evaluation independence). */
export function refusedSetFile(file: string): boolean {
  return /sealed|mixed\.v/i.test(path.basename(file));
}

interface CallCount {
  byUseCase: Record<string, number>; aborted: Record<string, number>; embeddings: number;
  /** AM-NFR1-HEDGE: hedges sent / whose reply was used, by use case; generative HTTP requests sent */
  hedged: Record<string, number>; hedgeWon: Record<string, number>; sends: number;
}
const STEPS = ["MASK", "ROUTE", "RETRIEVE", "NL_TO_SQL", "EXECUTE", "RATIONALE", "DOCS_ANSWER"] as const;

async function main(): Promise<number> {
  const files = (arg("--set") ?? path.join(APP_ROOT, "eval", "sets", "dev-hybrid.v1.json")).split(",").filter(Boolean);
  for (const f of files) {
    if (refusedSetFile(f)) {
      console.error("[DEV-HYBRID] refuses the SEALED / MIXED oracle sets");
      return 1;
    }
  }
  const runs = Number(arg("--runs") ?? 1);
  const concurrency = Math.max(1, Number(arg("--concurrency") ?? 1));
  const sequential = process.argv.includes("--sequential");
  const rowsFirst = process.argv.includes("--rows-first") || /^(true|1|on|yes)$/i.test((process.env.KAVACH_ROWS_FIRST ?? "").trim());
  const route = (arg("--route") ?? "AUTO").toUpperCase() as "AUTO" | "BOTH";
  const only = arg("--only")?.split(",");
  const items: Array<SetItem & { set: string }> = [];
  for (const f of files) {
    for (const it of readSetFile(f).items) {
      if (it.kind === "image") continue;
      if (only && !only.includes(it.id)) continue;
      items.push({ ...it, set: path.basename(f) });
    }
  }
  const kavachUrl = process.env.KAVACH_DATABASE_URL;
  const queryUrl = process.env.CCTNS_QUERY_DATABASE_URL;
  if (!kavachUrl || !queryUrl) {
    console.error("[DEV-HYBRID] KAVACH_DATABASE_URL and CCTNS_QUERY_DATABASE_URL are required");
    return 1;
  }
  await initSqlParser();
  const kavach = createKavachPool(kavachUrl);
  const queryPool = createQueryPool(queryUrl);
  try {
    const kavachQueryFn: QueryFn = (t, p) => kavach.query(t, p);
    // per-question gateway call counts (AsyncLocalStorage: correct under concurrency); a re-ask is a second DOCS_ANSWER
    const als = new AsyncLocalStorage<CallCount>();
    // generative HTTP sends per question (embedding requests excluded): original attempts, retries, repairs, hedges
    const countingFetch: typeof fetch = (input, init) => {
      const c = als.getStore();
      if (c && !/embed/i.test(String(input))) c.sends++;
      return fetch(input, init);
    };
    const base = createLlmProvider({ queryFn: kavachQueryFn, fetchFn: countingFetch });
    const active = await base.getActiveProvider();
    if (!active.available) {
      console.error("[DEV-HYBRID] no LLM provider configured");
      return 1;
    }
    const llm = {
      ...base,
      llmRoute: (async (req: { useCase: string }) => {
        const c = als.getStore();
        if (c) c.byUseCase[req.useCase] = (c.byUseCase[req.useCase] ?? 0) + 1;
        const noteHedge = (h: { winner?: string } | undefined) => {
          if (!c || !h) return;
          c.hedged[req.useCase] = (c.hedged[req.useCase] ?? 0) + 1;
          if (h.winner === "hedge") c.hedgeWon[req.useCase] = (c.hedgeWon[req.useCase] ?? 0) + 1;
        };
        try {
          const r = await (base.llmRoute as (r: unknown) => Promise<{ hedge?: { winner?: string } }>)(req);
          noteHedge(r.hedge);
          return r;
        } catch (err) {
          noteHedge((err as { detail?: { hedge?: { winner?: string } }; hedge?: { winner?: string } }).detail?.hedge);
          if (c && (err as { code?: string }).code === "LLM_CALL_ABORTED") c.aborted[req.useCase] = (c.aborted[req.useCase] ?? 0) + 1;
          throw err;
        }
      }) as unknown as typeof base.llmRoute,
      embed: (async (req: unknown) => {
        const c = als.getStore();
        if (c) c.embeddings++;
        return (base.embed as (r: unknown) => Promise<unknown>)(req);
      }) as typeof base.embed,
    };
    const dictionary = createDictionaryService({ queryPool, ttlSeconds: 600 });
    await dictionary.refresh();
    const hybrid = buildHybridHooks({ kavachPool: kavach, llm, dictionary: () => dictionary.get() });
    const deps = buildKavachNlDeps({ kavachQueryFn, queryPool, llmProvider: llm, dictionary, statementTimeoutMs: () => 10000, hybrid });
    if (sequential) (deps as NlQueryRouteDeps & { parallelHybrid?: boolean }).parallelHybrid = false;
    deps.rowsFirst = rowsFirst;
    const principal = { userId: "dev-hybrid", scopePaths: ["ap"], roles: ["analyst"] };
    const docSha = new Map<string, string>(
      (await kavach.query<{ id: string; sha: string }>("SELECT document_id::text AS id, sha256 AS sha FROM kavach.document")).rows.map((r) => [r.id, r.sha.trim()]),
    );
    // expected rows: frozen ones from the file, else computed from expected_sql (same executor + principal)
    const expectedOf = new Map<string, ExpectedResult | null>();
    for (const it of items) {
      if (it.expected?.columns && it.expected.rows) {
        expectedOf.set(it.id, { columns: it.expected.columns, rows: it.expected.rows, orderSensitive: !!it.expected.orderSensitive });
      } else if (it.expected_sql) {
        try {
          const r = await deps.executeScoped!(it.expected_sql, principal);
          const columns = Object.keys(r.rows[0] ?? {});
          expectedOf.set(it.id, { columns, rows: r.rows.map((row) => columns.map((c) => row[c])), orderSensitive: /\border\s+by\b/i.test(it.expected_sql) });
        } catch {
          expectedOf.set(it.id, null);
        }
      } else expectedOf.set(it.id, null);
    }

    const queue: Array<{ run: number; it: (typeof items)[number] }> = [];
    for (let run = 1; run <= runs; run++) for (const it of items) queue.push({ run, it });
    const results: Array<Record<string, unknown>> = [];
    const wall0 = Date.now();
    const worker = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const { run, it } = job;
        const counts: CallCount = { byUseCase: {}, aborted: {}, embeddings: 0, hedged: {}, hedgeWon: {}, sends: 0 };
        const t0 = Date.now();
        let rowsReadyMs: number | null = null;
        const out = await als.run(counts, () => runNlQuery(deps, {
          requestId: `dev-hybrid-${run}-${it.id}`, principal, question: it.question, language: it.language, route,
          onRowsReady: () => { rowsReadyMs = Date.now() - t0; },
        }));
        const ms = Date.now() - t0;
        const docsCalls = counts.byUseCase.DOCS_ANSWER ?? 0;
        const r: Record<string, unknown> = { run, set: it.set, id: it.id, kind: it.kind, language: it.language, outcome: out.kind, ms, docsCalls, calls: counts, rowsReadyMs };
        // rows were sent first and the question then failed (the UI withdraws them): route SQL, outcome not answered
        if (rowsReadyMs !== null && out.kind !== "answered") Object.assign(r, { route: "SQL", rowsWithdrawn: true });
        if (out.kind === "answered") {
          const b = out.body;
          const cites = b.citations as Array<{ documentId: string; chunkId: string }>;
          const wanted = new Set((it.expected?.documents ?? []).map((s) => s.toLowerCase()));
          const stepMs: Record<string, number> = {};
          for (const t of b.trace) stepMs[t.step] = (stepMs[t.step] ?? 0) + t.durationMs;
          const routeStep = b.trace.find((t) => t.step === "ROUTE");
          const retrieve = b.trace.find((t) => t.step === "RETRIEVE");
          const sources = ((retrieve?.detail as { sources?: Array<{ documentId: string }> } | undefined)?.sources ?? []);
          const expected = expectedOf.get(it.id) ?? null;
          Object.assign(r, {
            route: b.route, cited: cites.length, docCited: wanted.size > 0 ? cites.some((c) => wanted.has((docSha.get(c.documentId) ?? "").toLowerCase())) : null,
            retrievedExpected: sources.some((s) => wanted.has((docSha.get(s.documentId) ?? "").toLowerCase())), retrieved: sources.length,
            rowsOk: expected && b.route !== "DOCS" ? rowsMatch(expected, b) : null,
            stepMs, speculative: (routeStep?.detail as { speculative?: unknown } | undefined)?.speculative ?? null,
            notices: b.notices, answer: String(b.answer ?? "").slice(0, 400),
          });
        } else if (out.kind === "rejected") {
          r.reason = out.reason;
        }
        results.push(r);
        console.log(`[DEV-HYBRID] run ${run} ${it.id} ${out.kind} route=${r.route ?? "-"} cited=${r.cited ?? "-"} docCited=${r.docCited ?? "-"} rowsOk=${r.rowsOk ?? "-"} calls=${JSON.stringify(counts.byUseCase)} ${rowsReadyMs !== null ? `rows ${rowsReadyMs} ms / ` : ""}${ms} ms`);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const wallMs = Date.now() - wall0;

    const answered = results.filter((r) => r.outcome === "answered");
    const n = results.length;
    const byRoute: Record<string, unknown> = {};
    for (const rt of ["SQL", "DOCS", "BOTH"]) {
      const rr = answered.filter((r) => r.route === rt);
      const steps: Record<string, unknown> = {};
      for (const s of STEPS) {
        const xs = rr.map((r) => (r.stepMs as Record<string, number>)[s]).filter((x) => typeof x === "number");
        if (xs.length) steps[s] = p5095(xs);
      }
      byRoute[rt] = { ...p5095(rr.map((r) => r.ms as number)), steps };
    }
    const hybridAnswered = answered.filter((r) => r.route === "DOCS" || r.route === "BOTH");
    // AM-NFR1-ROWSFIRST: SQL-route questions — rows-ready (rows first: when the provisional body went out; otherwise the
    // answer itself) and full answer, over answered SQL questions
    const sqlAnswered = answered.filter((r) => r.route === "SQL");
    const sqlRowsReady = sqlAnswered.map((r) => (typeof r.rowsReadyMs === "number" ? r.rowsReadyMs : (r.ms as number)));
    const withRowsExpected = results.filter((r) => r.kind !== "docs" && expectedOf.get(r.id as string));
    const totalCalls: Record<string, number> = {};
    const totalAborted: Record<string, number> = {};
    let embeddings = 0;
    let sends = 0;
    const hedged: Record<string, number> = {};
    const hedgeWon: Record<string, number> = {};
    for (const r of results) {
      const c = r.calls as CallCount;
      for (const [k, v] of Object.entries(c.byUseCase)) totalCalls[k] = (totalCalls[k] ?? 0) + v;
      for (const [k, v] of Object.entries(c.aborted)) totalAborted[k] = (totalAborted[k] ?? 0) + v;
      for (const [k, v] of Object.entries(c.hedged)) hedged[k] = (hedged[k] ?? 0) + v;
      for (const [k, v] of Object.entries(c.hedgeWon)) hedgeWon[k] = (hedgeWon[k] ?? 0) + v;
      embeddings += c.embeddings;
      sends += c.sends;
    }
    const sumOf = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
    const logicalCalls = sumOf(totalCalls);
    const summary = {
      sets: files.map((f) => path.basename(f)), runs, route, concurrency, parallelHybrid: !sequential, items: items.length, questions: n,
      provider: active.provider, model: active.model, wallMs,
      citationRate: answered.filter((r) => (r.cited as number) > 0).length / n,
      hybridCitationRate: hybridAnswered.length ? hybridAnswered.filter((r) => (r.cited as number) > 0).length / hybridAnswered.length : null,
      expectedDocCitedRate: answered.filter((r) => r.docCited === true).length / Math.max(1, results.filter((r) => r.set === "dev-hybrid.v1.json").length),
      rowsCorrectRate: withRowsExpected.filter((r) => r.rowsOk === true).length / Math.max(1, withRowsExpected.length),
      rowsCorrect: `${withRowsExpected.filter((r) => r.rowsOk === true).length}/${withRowsExpected.length}`,
      routes: Object.fromEntries(["SQL", "DOCS", "BOTH"].map((rt) => [rt, answered.filter((r) => r.route === rt).length])),
      outcomeFailures: results.filter((r) => r.outcome !== "answered").map((r) => `${r.run}:${r.id}:${r.outcome}${r.reason ? `(${r.reason})` : ""}`),
      reasks: results.filter((r) => (r.docsCalls as number) > 1).length,
      latencyMs: p5095(answered.map((r) => r.ms as number)),
      hybridLatencyMs: p5095(hybridAnswered.map((r) => r.ms as number)),
      rowsFirst,
      sqlRowsReadyMs: p509095(sqlRowsReady),
      sqlFullAnswerMs: p509095(sqlAnswered.map((r) => r.ms as number)),
      hybridLatencyP90Ms: p509095(hybridAnswered.map((r) => r.ms as number)),
      rowsWithdrawn: results.filter((r) => r.rowsWithdrawn === true).map((r) => `${r.run}:${r.id}:${r.outcome}`),
      byRoute,
      gatewayCalls: { started: totalCalls, aborted: totalAborted, embeddings, perQuestion: logicalCalls / Math.max(1, n) },
      hedging: {
        enabled: !/^(0|false|off|no)$/i.test((process.env.LLM_HEDGE_ENABLED ?? "").trim()),
        fired: hedged, won: hedgeWon, firedTotal: sumOf(hedged), wonTotal: sumOf(hedgeWon),
        // generative HTTP requests actually sent (attempts + retries + repairs + hedges) vs logical llmRoute calls
        sends, sendsPer100Questions: Math.round((sends / Math.max(1, n)) * 1000) / 10, logicalCalls,
        hedgesPer100Questions: Math.round((sumOf(hedged) / Math.max(1, n)) * 1000) / 10,
      },
      perRun: Array.from({ length: runs }, (_, i) => {
        const rr = results.filter((r) => r.run === i + 1);
        return { run: i + 1, cited: rr.filter((r) => (r.cited as number) > 0).length, rowsOk: rr.filter((r) => r.rowsOk === true).length, of: rr.length };
      }),
    };
    console.log(`[DEV-HYBRID] ${JSON.stringify(summary)}`);
    const out = arg("--out");
    if (out) writeFileSync(out, JSON.stringify({ summary, results }, null, 2));
    return 0;
  } finally {
    await queryPool.end();
    await kavach.end();
  }
}

if (require.main === module) {
  main().then((c) => process.exit(c), (e) => { console.error(`[DEV-HYBRID] FAILED ${(e as Error).message}`); process.exit(1); });
}
