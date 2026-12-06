/**
 * Developer measurement for the hybrid path (RB-P17-STABILITY, AM-RBP17). NOT an acceptance oracle: it runs the
 * executor-authored development set eval/sets/dev-hybrid.v1.json (REHEARSAL file shape, LLD FR-007 §8.1; category
 * MIXED, kind "mixed") through the ONE pipeline (runNlQuery + the KAVACH hook bundle + the hybrid hooks), exactly as
 * scripts/eval.ts runs MIXED, and prints per-item and summary numbers:
 *   cited        ≥ 1 citation in the response;
 *   docCited     ≥ 1 cited chunk belongs to a document whose sha256 ∈ expected.documents;
 *   rowsOk       rowsMatch(expected columns/rows, response rows);
 *   outcome      answered / rejected / unavailable …; route as decided;
 *   latency      total and the DOCS_ANSWER step (ms), p50 / p95 over all answered items of all runs;
 *   docsCalls    DOCS_ANSWER provider calls for the question (2 = the AM-RBP17 citation re-ask ran).
 *   npx tsx scripts/dev-hybrid.ts [--set <file>] [--runs N] [--route AUTO|BOTH] [--only id,id] [--out <json>]
 * Env as scripts/eval.ts (KAVACH_DATABASE_URL, CCTNS_QUERY_DATABASE_URL, the operator's LLM key from the environment).
 * It never reads the SEALED or MIXED sets.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createLlmProvider, runNlQuery, type QueryFn } from "@puda/api-core";
import { createKavachPool, createQueryPool } from "../src/db";
import { createDictionaryService } from "../src/query/dictionary";
import { APP_ROOT, buildKavachNlDeps } from "../src/query/kavach-nl-deps";
import { initSqlParser } from "../src/query/sql-validator";
import { buildHybridHooks } from "../src/query/hybrid";
import { rowsMatch } from "../src/evaluation/row-compare";
import { readSetFile } from "../src/rehearsal/run-files";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

async function main(): Promise<number> {
  const file = arg("--set") ?? path.join(APP_ROOT, "eval", "sets", "dev-hybrid.v1.json");
  if (/sealed|mixed\.v/i.test(path.basename(file))) {
    console.error("[DEV-HYBRID] refuses the SEALED / MIXED oracle sets");
    return 1;
  }
  const runs = Number(arg("--runs") ?? 1);
  const route = (arg("--route") ?? "AUTO").toUpperCase() as "AUTO" | "BOTH";
  const only = arg("--only")?.split(",");
  const set = readSetFile(file);
  const items = set.items.filter((i) => !only || only.includes(i.id));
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
    const base = createLlmProvider({ queryFn: kavachQueryFn });
    const active = await base.getActiveProvider();
    if (!active.available) {
      console.error("[DEV-HYBRID] no LLM provider configured");
      return 1;
    }
    // count DOCS_ANSWER provider calls per question (a re-ask is a second call)
    let docsCalls = 0;
    const llm = { ...base, llmRoute: (async (req: { useCase: string }) => {
      if (req.useCase === "DOCS_ANSWER") docsCalls++;
      return (base.llmRoute as (r: unknown) => Promise<unknown>)(req);
    }) as typeof base.llmRoute };
    const dictionary = createDictionaryService({ queryPool, ttlSeconds: 600 });
    await dictionary.refresh();
    const hybrid = buildHybridHooks({ kavachPool: kavach, llm, dictionary: () => dictionary.get() });
    const deps = buildKavachNlDeps({ kavachQueryFn, queryPool, llmProvider: llm, dictionary, statementTimeoutMs: () => 10000, hybrid });
    const docSha = new Map<string, string>(
      (await kavach.query<{ id: string; sha: string }>("SELECT document_id::text AS id, sha256 AS sha FROM kavach.document")).rows.map((r) => [r.id, r.sha.trim()]),
    );
    const results: Array<Record<string, unknown>> = [];
    for (let run = 1; run <= runs; run++) {
      for (const it of items) {
        docsCalls = 0;
        const t0 = Date.now();
        const out = await runNlQuery(deps, {
          requestId: `dev-hybrid-${run}-${it.id}`, principal: { userId: "dev-hybrid", scopePaths: ["ap"], roles: ["analyst"] },
          question: it.question, language: it.language, route,
        });
        const ms = Date.now() - t0;
        const r: Record<string, unknown> = { run, id: it.id, language: it.language, outcome: out.kind, ms, docsCalls };
        if (out.kind === "answered") {
          const b = out.body;
          const cites = b.citations as Array<{ documentId: string; chunkId: string }>;
          const wanted = new Set((it.expected?.documents ?? []).map((s) => s.toLowerCase()));
          const docsStep = b.trace.find((t) => t.step === "DOCS_ANSWER");
          const retrieve = b.trace.find((t) => t.step === "RETRIEVE");
          const sources = ((retrieve?.detail as { sources?: Array<{ documentId: string }> } | undefined)?.sources ?? []);
          Object.assign(r, {
            route: b.route, cited: cites.length, docCited: cites.some((c) => wanted.has((docSha.get(c.documentId) ?? "").toLowerCase())),
            retrievedExpected: sources.some((s) => wanted.has((docSha.get(s.documentId) ?? "").toLowerCase())), retrieved: sources.length,
            rowsOk: it.expected?.columns && it.expected.rows
              ? rowsMatch({ columns: it.expected.columns, rows: it.expected.rows, orderSensitive: !!it.expected.orderSensitive }, b)
              : null,
            docsMs: docsStep?.durationMs ?? null, notices: b.notices, answer: String(b.answer ?? "").slice(0, 400),
          });
        } else if (out.kind === "rejected") {
          r.reason = out.reason;
        }
        results.push(r);
        console.log(`[DEV-HYBRID] run ${run} ${it.id} ${out.kind} route=${r.route ?? "-"} cited=${r.cited ?? "-"} docCited=${r.docCited ?? "-"} rowsOk=${r.rowsOk ?? "-"} docsCalls=${docsCalls} ${ms} ms`);
      }
    }
    const answered = results.filter((r) => r.outcome === "answered");
    const n = results.length;
    const summary = {
      set: path.basename(file), runs, route, items: items.length, questions: n, provider: active.provider, model: active.model,
      citationRate: answered.filter((r) => (r.cited as number) > 0).length / n,
      expectedDocCitedRate: answered.filter((r) => r.docCited).length / n,
      rowsCorrectRate: answered.filter((r) => r.rowsOk === true).length / n,
      routeBothRate: answered.filter((r) => r.route === "BOTH").length / n,
      outcomeFailures: results.filter((r) => r.outcome !== "answered").map((r) => `${r.run}:${r.id}:${r.outcome}${r.reason ? `(${r.reason})` : ""}`),
      reasks: results.filter((r) => (r.docsCalls as number) > 1).length,
      latencyMs: { p50: pct(answered.map((r) => r.ms as number), 50), p95: pct(answered.map((r) => r.ms as number), 95) },
      docsAnswerMs: {
        p50: pct(answered.filter((r) => r.docsMs !== null).map((r) => r.docsMs as number), 50),
        p95: pct(answered.filter((r) => r.docsMs !== null).map((r) => r.docsMs as number), 95),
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
