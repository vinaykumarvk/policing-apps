// TS-NFR-PERF-01, query part (NFR-1; AT-FR004-27): p95 end-to-end latency of POST /api/v1/query for SQL questions
// <= 15 s "server receive → response sent, cloud model latency included", 10 concurrent users, synthetic 100k FIRs
// (nfr-thresholds.yaml NFR-1). The thresholds are asserted here, so the exit code is the verdict.
//   1. NFR-1 itself needs the REAL gateway: the operator's LLM key in the environment (never a file) and the SEALED
//      question set (SQL items, cycled). Without either, that case FAILS (never skips) with "operator input missing".
//   2. A second case measures the pipeline WITHOUT the model (zero-latency scripted gateway returning the TUNING SQL)
//      under the same load, so a breach can be attributed (database / pipeline vs model) — it is not NFR-1 evidence.
// Data: generator --seed 42 --firs 100000 in the throwaway test container.
// P14 (TC-005-35, TC-006-31): the hybrid (DOCS/BOTH, p95 ≤ 25 s) and image (p95 ≤ 25 s) shares of the NFR-1 mix —
// again a no-model attribution case plus the real-gateway case that needs the operator's key, the MIXED set, the
// licensed D-DOCS corpus (docs/tests/fixtures/kavach-docs) and the 10 review images (docs/tests/fixtures/images).
import { existsSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { requireDbReady, testConfig, testDb } from "../helpers";
import { buildKavachApp } from "../../app";
import { createKavachSession } from "../../auth/session";
import { loadFewShot } from "../../query/kavach-nl-deps";
import { IMAGES10_MANIFEST, SET_FILES, loadSet } from "../../../scripts/eval";
import { runIngestCorpus } from "../../../scripts/ingest-corpus";
import { loadImages10Manifest, readEntryImage } from "../../evaluation/images10";
import { createObjectStore } from "../../storage/object-store";
import { ingestDocument } from "../../documents/ingest";
import { cctnsSizedDb, ensurePromptsSynced, login, scratchKavachDb, startQueryApp, type QueryApp, type QueryDb } from "../../../test/helpers/query-env";
import { makeJpeg, makePdf, multipart, SOP_PAGES } from "../../../test/helpers/fixtures";
import { randomBytes } from "node:crypto";

const FIRS = 100_000; // nfr-thresholds NFR-1 data: synthetic 100k FIRs (generator --firs 100000 --seed 42)
const CONCURRENCY = 10;
const SQL_P95_MS = 15_000; // NFR-1 v3 sql_rows_ready_p95_s (rows-first on) / v2 sql_questions_p95_s (off)
const HYBRID_P95_MS = 25_000; // NFR-1 hybrid_questions_p95_s
const IMAGE_P95_MS = 25_000; // NFR-1 image_questions_p95_s
const DDOCS_DIR = path.resolve(__dirname, "../../../../../docs/tests/fixtures/kavach-docs");

type Job = { kind: "query"; question: string; route: string } | { kind: "image"; bytes: Buffer; filename: string; question: string | null };

/** The NFR-1 mix on `cookies.length` concurrent users: query jobs (POST /query) and image jobs (POST /images). */
async function runMixLoad(qa: { app: QueryApp["app"] }, cookies: string[], jobs: Job[]): Promise<{ elapsed: Record<string, number[]>; statuses: Record<string, number[]> }> {
  const elapsed: Record<string, number[]> = { query: [], image: [] };
  const statuses: Record<string, number[]> = { query: [], image: [] };
  let next = 0;
  await Promise.all(cookies.map(async (cookie) => {
    for (;;) {
      const i = next++;
      if (i >= jobs.length) return;
      const j = jobs[i];
      const t0 = performance.now();
      let status: number;
      if (j.kind === "query") {
        status = (await qa.app.inject({ method: "POST", url: "/api/v1/query", headers: { cookie }, payload: { question: j.question, route: j.route } })).statusCode;
      } else {
        const f = multipart([...(j.question ? [{ name: "question", value: j.question }] : []), { name: "file", filename: j.filename, contentType: "application/octet-stream", data: j.bytes }]);
        status = (await qa.app.inject({ method: "POST", url: "/api/v1/images", headers: { cookie, ...f.headers }, payload: f.payload })).statusCode;
      }
      elapsed[j.kind].push(performance.now() - t0);
      statuses[j.kind].push(status);
    }
  }));
  return { elapsed, statuses };
}
const PROVIDER_KEYS = ["OPEN_AI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"] as const;

let db: QueryDb;

const p95 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(0.95 * s.length) - 1)];
};
const pct = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(q * s.length) - 1)];
};

/**
 * elapsed = full answer (POST → final outcome); rowsReady = POST → the 202 provisional rows (AM-NFR1-ROWSFIRST, adopted)
 * or, when rows were not sent first, the same as elapsed. With rows-first, a 202 is followed by the long-poll
 * GET /api/v1/query/{id}/result until the final status; `statuses` holds the FINAL status.
 */
async function runLoad(qa: { app: QueryApp["app"] }, cookies: string[], questions: string[]): Promise<{ elapsed: number[]; rowsReady: number[]; statuses: number[]; provisional: number; withdrawn: number }> {
  const elapsed: number[] = [];
  const rowsReady: number[] = [];
  const statuses: number[] = [];
  let provisional = 0;
  let withdrawn = 0; // NFR-1 v3 reported: rows sent first, then the question failed (rows withdrawn)
  let next = 0;
  await Promise.all(
    cookies.map(async (cookie) => {
      for (;;) {
        const i = next++;
        if (i >= questions.length) return;
        const t0 = performance.now();
        let res = await qa.app.inject({ method: "POST", url: "/api/v1/query", headers: { cookie }, payload: { question: questions[i], route: "SQL" } });
        const tRows = performance.now() - t0;
        if (res.statusCode === 202) {
          provisional++;
          const queryId = (res.json() as { queryId: string }).queryId;
          while (res.statusCode === 202) res = await qa.app.inject({ method: "GET", url: `/api/v1/query/${queryId}/result?waitMs=25000`, headers: { cookie } });
          if (res.statusCode !== 200) withdrawn++;
        }
        elapsed.push(performance.now() - t0);
        rowsReady.push(tRows);
        statuses.push(res.statusCode);
      }
    }),
  );
  return { elapsed, rowsReady, statuses, provisional, withdrawn };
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
    // AM-NFR1-ROWSFIRST (adopted 2026-12-07): KAVACH_ROWS_FIRST=true measures rows-ready p95 (the NFR-1 v3 SQL metric; the gate runs with it on) and
    // still prints the full-answer p95 (reported, not gated); off → the NFR-1 v2 end-to-end metric, asserted as before
    const rowsFirst = /^(true|1|on|yes)$/i.test((process.env.KAVACH_ROWS_FIRST ?? "").trim());
    const app = await buildKavachApp(testConfig({ queryDatabaseUrl: db.query, rowsFirst }), {
      logger: false, rateLimitNamespace: randomBytes(8).toString("hex"), jwks: null, kavachPool: kavach, session: createKavachSession({ secret: randomBytes(32), secureCookies: false }),
    });
    try {
      await app.ready();
      const qa = { app } as QueryApp;
      const cookies: string[] = [];
      for (let i = 0; i < CONCURRENCY; i++) cookies.push((await login(qa, { u: `nfr1_${i}`, roles: ["ap_officer", "sp"], paths: ["ap.rng_guntur.dst_2814"] })).cookie);
      const { elapsed, rowsReady, statuses, provisional, withdrawn } = await runLoad(qa, cookies, questions);
      const sqlLog = await kavach.query(
        `SELECT latency_ms, (SELECT (t->'detail'->>'rowsReadyMs')::int FROM jsonb_array_elements(trace) t WHERE t->>'step' = 'ROWS_READY' LIMIT 1) AS rows_ready_ms
           FROM kavach.query_log WHERE user_id LIKE 'nfr1_%' AND route = 'SQL'`,
      );
      const p = p95(elapsed);
      const pLog = p95(sqlLog.rows.map((r) => Number(r.latency_ms)));
      const pRows = p95(rowsReady);
      const pRowsLog = p95(sqlLog.rows.map((r) => (r.rows_ready_ms === null ? Number(r.latency_ms) : Number(r.rows_ready_ms))));
      console.log(`[NFR-1] ${statuses.length} SQL questions, ${CONCURRENCY} users: p95 ${Math.round(p)} ms (request), p95 ${pLog} ms (query_log.latency_ms); statuses ${JSON.stringify(statuses.reduce<Record<number, number>>((a, s) => ({ ...a, [s]: (a[s] ?? 0) + 1 }), {}))}`);
      console.log(`[NFR-1] rows-first ${rowsFirst ? "ON" : "off"}: rows-ready p95 ${Math.round(pRows)} ms (request), ${pRowsLog} ms (query_log ROWS_READY); full-answer p95 ${Math.round(p)} ms (request), ${pLog} ms (query_log); provisional 202s ${provisional}/${statuses.length}`);
      console.log(`[NFR-1] full answer (reported, not gated): p50 ${Math.round(pct(elapsed, 0.5))} ms, p90 ${Math.round(pct(elapsed, 0.9))} ms, p95 ${Math.round(p)} ms; rows withdrawn ${withdrawn}`);
      expect(statuses.length).toBe(questions.length);
      if (rowsFirst) {
        // NFR-1 v3 (AM-NFR1-ROWSFIRST adopted 2026-12-07): rows-ready p95 <= 15 s; full answer reported, not gated
        expect(pRows).toBeLessThanOrEqual(SQL_P95_MS);
        expect(pRowsLog).toBeLessThanOrEqual(SQL_P95_MS);
      } else {
        expect(p).toBeLessThanOrEqual(SQL_P95_MS);
        expect(pLog).toBeLessThanOrEqual(SQL_P95_MS);
      }
    } finally {
      await app.close();
      await kavach.end();
    }
  }, 900_000);

  it(`hybrid + image share without the model (TC-005-35 / TC-006-31 attribution): DOCS/BOTH and image p95 well inside the ${HYBRID_P95_MS / 1000} s budget`, async () => {
    const kdb = await scratchKavachDb("p14_perf");
    const tuning = loadFewShot();
    let k = 0;
    const qa = await startQueryApp(db, {
      kavachDb: kdb,
      script: (call) => {
        if (call.useCase === "NL_TO_SQL") return { json: { sql: tuning[k++ % tuning.length].sql, tables: [], assumptions: [] } };
        if (call.useCase === "DOCS_ANSWER") return { json: { answer: "Step A [1].", citations: [{ n: 1, chunkId: /chunkId=([0-9a-f-]{36})/.exec(call.user)?.[1] ?? "" }] } };
        if (call.useCase === "VISION_ANALYSIS") return { json: { description: "d", answer: null, objects: [], text: [], plates: [] } };
        return { json: { answer: "ok", rationale: "ok", language: "en" } };
      },
    });
    try {
      await ingestDocument({ kavachPool: qa.kavach, store: qa.store, llm: qa.gw.llm }, {
        bytes: makePdf(SOP_PAGES), title: "Perf SOP (synthetic)", docType: "SOP", language: "en", sourceUrl: null, licence: "CC-BY-4.0 (test)", actor: "perf", requestId: "perf",
      });
      const cookies: string[] = [];
      for (let i = 0; i < CONCURRENCY; i++) cookies.push((await login(qa, { u: `perfh_${i}`, roles: ["ap_officer", "sp"], paths: ["ap"] })).cookie);
      const jobs: Job[] = [];
      for (let i = 0; i < 40; i++) {
        jobs.push(i % 8 < 5 ? { kind: "query", question: `Hybrid perf question ${i} about the SOP`, route: i % 2 ? "BOTH" : "DOCS" } : { kind: "image", bytes: makeJpeg(200_000 + i, i), filename: `p${i}.jpg`, question: null });
      }
      const { elapsed, statuses } = await runMixLoad(qa, cookies, jobs);
      const ph = p95(elapsed.query);
      const pi = p95(elapsed.image);
      console.log(`[TS-NFR-PERF-01] no-model hybrid: ${statuses.query.filter((s) => s === 200).length}/${statuses.query.length} answered, p95 ${Math.round(ph)} ms; image: ${statuses.image.filter((s) => s === 201).length}/${statuses.image.length} analysed, p95 ${Math.round(pi)} ms`);
      expect(statuses.query.every((s) => s === 200)).toBe(true);
      expect(statuses.image.every((s) => s === 201)).toBe(true);
      expect(ph).toBeLessThan(HYBRID_P95_MS / 3); // leaves ≥ 2/3 of the budget to the router, embedding and docs-answer calls
      expect(pi).toBeLessThan(IMAGE_P95_MS / 3);
    } finally {
      await qa.close();
    }
  }, 600_000);

  it(`NFR-1: hybrid (DOCS/BOTH) p95 <= ${HYBRID_P95_MS / 1000} s and image p95 <= ${IMAGE_P95_MS / 1000} s with the real gateway (operator key + MIXED set + D-DOCS + 10 images)`, async () => {
    const key = PROVIDER_KEYS.find((k) => (process.env[k] ?? "").trim() !== "");
    expect(key, "operator input missing: no LLM API key (OPEN_AI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY) in the environment").toBeDefined();
    expect(existsSync(SET_FILES.MIXED), "operator input missing: eval/sets/mixed.v1.json (MIXED set)").toBe(true);
    expect(existsSync(path.join(DDOCS_DIR, "manifest.json")), "operator input missing: the licensed D-DOCS corpus (docs/tests/fixtures/kavach-docs/manifest.json)").toBe(true);
    expect(existsSync(IMAGES10_MANIFEST), "operator input missing: the 10 review images (docs/tests/fixtures/images/manifest.json)").toBe(true);
    expect(process.env.MINIO_ENDPOINT, "MINIO_ENDPOINT (bundle object store) is required for the image share").toBeTruthy();
    const mixed = loadSet("MIXED").map((i) => i.question);
    const { dir, entries } = loadImages10Manifest(IMAGES10_MANIFEST);
    const images = entries.map((e) => ({ ...readEntryImage(dir, e), file: e.file, question: e.question }));
    const kdb = await scratchKavachDb("p14_nfr1");
    const kavach = new Pool({ connectionString: kdb.apiUrl, max: 6 });
    const store = createObjectStore();
    const app = await buildKavachApp(testConfig({ queryDatabaseUrl: db.query }), {
      logger: false, rateLimitNamespace: randomBytes(8).toString("hex"), jwks: null, kavachPool: kavach, objectStore: store, session: createKavachSession({ secret: randomBytes(32), secureCookies: false }),
    });
    try {
      await app.ready();
      const ing = await runIngestCorpus(DDOCS_DIR, { kavachPool: kavach, store, llm: app.kavach.llm }, () => undefined);
      expect(ing.failed, "D-DOCS ingest failures").toBe(0);
      const qa = { app } as QueryApp;
      const cookies: string[] = [];
      for (let i = 0; i < CONCURRENCY; i++) cookies.push((await login(qa, { u: `nfr1h_${i}`, roles: ["ap_officer", "sp"], paths: ["ap.rng_guntur.dst_2814"] })).cookie);
      // 25 % hybrid : 15 % image of the NFR-1 mix → 5 : 3, cycled
      const jobs: Job[] = [];
      for (let i = 0; i < 80; i++) {
        if (i % 8 < 5) jobs.push({ kind: "query", question: mixed[i % mixed.length], route: "AUTO" });
        else { const im = images[i % images.length]; jobs.push({ kind: "image", bytes: im.bytes, filename: im.file, question: im.question }); }
      }
      const { elapsed, statuses } = await runMixLoad(qa, cookies, jobs);
      const hyb = await kavach.query("SELECT latency_ms FROM kavach.query_log WHERE user_id LIKE 'nfr1h_%' AND route IN ('DOCS','BOTH')");
      const pLog = p95(hyb.rows.map((r) => Number(r.latency_ms)));
      console.log(`[NFR-1] hybrid p95 ${Math.round(p95(elapsed.query))} ms (request), ${pLog} ms (query_log, DOCS/BOTH, n=${hyb.rows.length}); image p95 ${Math.round(p95(elapsed.image))} ms; statuses ${JSON.stringify(statuses)}`);
      expect(hyb.rows.length).toBeGreaterThan(0);
      expect(pLog).toBeLessThanOrEqual(HYBRID_P95_MS);
      expect(p95(elapsed.query)).toBeLessThanOrEqual(HYBRID_P95_MS);
      expect(p95(elapsed.image)).toBeLessThanOrEqual(IMAGE_P95_MS);
    } finally {
      await app.close();
      await kavach.end();
    }
  }, 900_000);
});
