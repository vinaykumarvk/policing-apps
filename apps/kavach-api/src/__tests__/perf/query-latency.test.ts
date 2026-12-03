// TS-NFR-PERF-01, query part (NFR-1; AT-FR004-27): p95 end-to-end latency of POST /api/v1/query for SQL questions
// <= 15 s "server receive → response sent, cloud model latency included", 10 concurrent users, synthetic 100k FIRs
// (nfr-thresholds.yaml NFR-1). The thresholds are asserted here, so the exit code is the verdict.
//   1. NFR-1 itself needs the REAL gateway: the operator's LLM key in the environment (never a file) and the SEALED
//      question set (SQL items, cycled). Without either, that case FAILS (never skips) with "operator input missing".
//   2. A second case measures the pipeline WITHOUT the model (zero-latency scripted gateway returning the TUNING SQL)
//      under the same load, so a breach can be attributed (database / pipeline vs model) — it is not NFR-1 evidence.
// Data: generator --seed 42 --firs 100000 in the throwaway test container.
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { requireDbReady, testConfig, testDb } from "../helpers";
import { buildKavachApp } from "../../app";
import { createKavachSession } from "../../auth/session";
import { loadFewShot } from "../../query/kavach-nl-deps";
import { SET_FILES, loadSet } from "../../../scripts/eval";
import { cctnsSizedDb, ensurePromptsSynced, login, startQueryApp, type QueryApp, type QueryDb } from "../../../test/helpers/query-env";
import { randomBytes } from "node:crypto";

const FIRS = 100_000; // nfr-thresholds NFR-1 data: synthetic 100k FIRs (generator --firs 100000 --seed 42)
const CONCURRENCY = 10;
const SQL_P95_MS = 15_000; // NFR-1 sql_questions_p95_s
const PROVIDER_KEYS = ["OPEN_AI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"] as const;

let db: QueryDb;

const p95 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(0.95 * s.length) - 1)];
};

async function runLoad(qa: { app: QueryApp["app"] }, cookies: string[], questions: string[]): Promise<{ elapsed: number[]; statuses: number[] }> {
  const elapsed: number[] = [];
  const statuses: number[] = [];
  let next = 0;
  await Promise.all(
    cookies.map(async (cookie) => {
      for (;;) {
        const i = next++;
        if (i >= questions.length) return;
        const t0 = performance.now();
        const res = await qa.app.inject({ method: "POST", url: "/api/v1/query", headers: { cookie }, payload: { question: questions[i], route: "SQL" } });
        elapsed.push(performance.now() - t0);
        statuses.push(res.statusCode);
      }
    }),
  );
  return { elapsed, statuses };
}

beforeAll(async () => {
  requireDbReady();
  db = await cctnsSizedDb("p13_perf", FIRS);
}, 600_000);

describe("TS-NFR-PERF-01 query-latency (NFR-1)", () => {
  let stub: QueryApp | null = null;
  afterAll(async () => {
    await stub?.close();
  });

  it(`pipeline without the model: ${CONCURRENCY} concurrent users, ${FIRS} FIRs — server-side p95 well inside the SQL budget`, async () => {
    const tuning = loadFewShot();
    let k = 0;
    stub = await startQueryApp(db, {
      script: (call) => {
        if (call.useCase === "NL_TO_SQL") return { json: { sql: tuning[k++ % tuning.length].sql, tables: [], assumptions: [] } };
        return { json: { answer: "ok", rationale: "ok", language: "en" } };
      },
    });
    const cookies: string[] = [];
    for (let i = 0; i < CONCURRENCY; i++) cookies.push((await login(stub, { u: `perf_${i}`, roles: ["ap_officer", "dgp"], paths: ["ap"] })).cookie);
    const questions = Array.from({ length: 50 }, (_, i) => `Performance question number ${i}`);
    const { elapsed, statuses } = await runLoad(stub, cookies, questions);
    const ok = statuses.filter((s) => s === 200).length;
    const p = p95(elapsed);
    console.log(`[TS-NFR-PERF-01] no-model pipeline: ${ok}/${statuses.length} answered, p95 ${Math.round(p)} ms, max ${Math.round(Math.max(...elapsed))} ms (${FIRS} FIRs, ${CONCURRENCY} users)`);
    expect(ok).toBe(questions.length);
    expect(p).toBeLessThan(SQL_P95_MS / 3); // leaves >= 10 s of the budget to the two model calls
  }, 600_000);

  it(`NFR-1: SQL questions p95 <= ${SQL_P95_MS / 1000} s with the real gateway (operator LLM key + SEALED set, synthetic data)`, async () => {
    const key = PROVIDER_KEYS.find((k) => (process.env[k] ?? "").trim() !== "");
    expect(key, "operator input missing: no LLM API key (OPEN_AI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY) in the environment").toBeDefined();
    expect(existsSync(SET_FILES.SEALED), "operator input missing: eval/sets/sealed.v1.json (held-out SEALED set)").toBe(true);
    const questions = loadSet("SEALED").filter((i) => !i.expects_docs).map((i) => i.question);
    await ensurePromptsSynced();
    const kavach = new Pool({ connectionString: testDb().apiUrl, max: 6 });
    // real shared gateway: masking, prompt versions, prediction log; provider from the environment only
    const app = await buildKavachApp(testConfig({ queryDatabaseUrl: db.query }), {
      logger: false, jwks: null, kavachPool: kavach, session: createKavachSession({ secret: randomBytes(32), secureCookies: false }),
    });
    try {
      await app.ready();
      const qa = { app } as QueryApp;
      const cookies: string[] = [];
      for (let i = 0; i < CONCURRENCY; i++) cookies.push((await login(qa, { u: `nfr1_${i}`, roles: ["ap_officer", "sp"], paths: ["ap.rng_guntur.dst_2814"] })).cookie);
      const { elapsed, statuses } = await runLoad(qa, cookies, questions);
      const sqlLog = await kavach.query("SELECT latency_ms FROM kavach.query_log WHERE user_id LIKE 'nfr1_%' AND route = 'SQL'");
      const p = p95(elapsed);
      const pLog = p95(sqlLog.rows.map((r) => Number(r.latency_ms)));
      console.log(`[NFR-1] ${statuses.length} SQL questions, ${CONCURRENCY} users: p95 ${Math.round(p)} ms (request), p95 ${pLog} ms (query_log.latency_ms); statuses ${JSON.stringify(statuses.reduce<Record<number, number>>((a, s) => ({ ...a, [s]: (a[s] ?? 0) + 1 }), {}))}`);
      expect(statuses.length).toBe(questions.length);
      expect(p).toBeLessThanOrEqual(SQL_P95_MS);
      expect(pLog).toBeLessThanOrEqual(SQL_P95_MS);
    } finally {
      await app.close();
      await kavach.end();
    }
  }, 900_000);
});
