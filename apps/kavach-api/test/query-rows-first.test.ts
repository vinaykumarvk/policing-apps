// AM-NFR1-ROWSFIRST (proposed; operator approval 2026-12-07 to build and measure) — kavach-api with KAVACH_ROWS_FIRST
// on: POST /api/v1/query answers a SQL-route question with 202 + a provisional body once EXECUTE finishes; the final
// outcome comes from GET /api/v1/query/{queryId}/result (kavachGetQueryResult, AUTH-KAV-QUERY-004). AT-FR004-20 as
// amended: a rationale failure after the rows were sent ends 503 LLM_UNAVAILABLE, rows never become an answer.
// Real kavach DB + D-SIM-1K cctns_sim in the throwaway container; scripted gateway (no network, no key).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requireDbReady } from "../src/__tests__/helpers";
import { loadConfig } from "../src/config";
import { ask, cctnsQueryDb, login, mintedSession, sqlScript, ssoLogin, startQueryApp, PERSONA, type QueryApp, type QueryDb, type Reply } from "./helpers/query-env";

const LIST_FIRS = "SELECT fir_id, ps_cd FROM cctns.t_fir_registration ORDER BY fir_id LIMIT 5";
const OUTCOME_EXPLAINING = "EXPLAINING";
const OUTCOME_ANSWERED = "ANSWERED";
const CODE_LLM_UNAVAILABLE = "LLM_UNAVAILABLE";
const CODE_NOT_FOUND = "NOT_FOUND";
const CODE_FORBIDDEN = "FORBIDDEN";
const CODE_SCOPE = "SCOPE_NOT_RESOLVED";

let db: QueryDb;
let on: QueryApp;
let off: QueryApp;

/** ANSWER_RATIONALE waits for the test's go (then answers, or fails with 503) */
function gatedRationale(fail = false) {
  let go!: () => void;
  const gate = new Promise<void>((r) => { go = r; });
  let started = false;
  const script = sqlScript([LIST_FIRS], async (call): Promise<Reply> => {
    started = true;
    await gate;
    if (fail) return { status: 503 };
    const total = /TOTAL ROWS: (\d+)/.exec(call.user)?.[1] ?? "0";
    return { json: { answer: `There are ${total} FIRs listed.`, rationale: "Listed the first FIRs.", language: "en" } };
  });
  return { script, go: () => go(), started: () => started };
}
const until = async (cond: () => boolean) => { for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 10)); };
const result = (qa: QueryApp, queryId: string, cookie?: string, waitMs?: number) =>
  qa.app.inject({ method: "GET", url: `/api/v1/query/${queryId}/result${waitMs === undefined ? "" : `?waitMs=${waitMs}`}`, ...(cookie ? { headers: { cookie } } : {}) });

beforeAll(async () => {
  requireDbReady();
  db = await cctnsQueryDb("rows_first");
  on = await startQueryApp(db, { config: { rowsFirst: true } });
  off = await startQueryApp(db);
});
afterAll(async () => {
  await on?.close();
  await off?.close();
});

describe("KAVACH_ROWS_FIRST config", () => {
  it("off unless true | 1 | on | yes", () => {
    const base = { KAVACH_MODE: "api", KAVACH_DATABASE_URL: "postgres://x@127.0.0.1/k", CCTNS_QUERY_DATABASE_URL: "postgres://x@127.0.0.1/c" };
    expect(loadConfig({ ...base } as NodeJS.ProcessEnv).rowsFirst).toBe(false);
    for (const v of ["false", "0", "", "off"]) expect(loadConfig({ ...base, KAVACH_ROWS_FIRST: v } as NodeJS.ProcessEnv).rowsFirst).toBe(false);
    for (const v of ["true", "1", "on", "YES"]) expect(loadConfig({ ...base, KAVACH_ROWS_FIRST: v } as NodeJS.ProcessEnv).rowsFirst).toBe(true);
  });
});

describe("AM-NFR1-ROWSFIRST off (default): today's behaviour", () => {
  it("POST 200 with answer + rows + rationale; no ROWS_READY step; no result route", async () => {
    off.gw.setScript(sqlScript([LIST_FIRS]));
    const { cookie } = await login(off, PERSONA["P-AN-GNT"]);
    const r = await ask(off, cookie, { question: "List five FIRs" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ outcome: OUTCOME_ANSWERED, route: "SQL", sql: LIST_FIRS });
    expect(r.body.answer).toBeTruthy();
    expect(r.body).not.toHaveProperty("rowsReadyMs");
    expect(r.body.trace.map((t: { step: string }) => t.step)).not.toContain("ROWS_READY");
    expect((await result(off, r.body.queryId, cookie)).statusCode).toBe(404);
  });
});

describe("AM-NFR1-ROWSFIRST on", () => {
  it("provisional → final: 202 EXPLAINING (rows, no answer), result 202 while explaining, then 200 ANSWERED; query_log records both latencies", async () => {
    const g = gatedRationale();
    on.gw.setScript(g.script);
    const { cookie } = await login(on, PERSONA["P-AN-GNT"]);
    const r = await ask(on, cookie, { question: "List five FIRs" });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body).toMatchObject({ outcome: OUTCOME_EXPLAINING, answer: null, rationale: null, route: "SQL", sql: LIST_FIRS, rowCount: 5 });
    expect(r.body.rows).toHaveLength(5);
    expect(r.body.resultPath).toBe(`/api/v1/query/${r.body.queryId}/result`);
    expect(typeof r.body.rowsReadyMs).toBe("number");
    expect((await result(on, r.body.queryId, cookie, 0)).statusCode).toBe(202);
    const pending = result(on, r.body.queryId, cookie);
    await until(() => g.started());
    g.go();
    const f = await pending;
    expect(f.statusCode).toBe(200);
    const b = f.json();
    expect(b).toMatchObject({ outcome: OUTCOME_ANSWERED, answer: "There are 5 FIRs listed.", rationale: "Listed the first FIRs.", sql: LIST_FIRS, rowsReadyMs: r.body.rowsReadyMs });
    expect(b.rows).toEqual(r.body.rows);
    const steps = b.trace.map((t: { step: string }) => t.step);
    expect(steps.slice(-3)).toEqual(["EXECUTE", "ROWS_READY", "RATIONALE"]);
    const log = await on.kavach.query(
      `SELECT outcome, latency_ms, (SELECT (t->'detail'->>'rowsReadyMs')::int FROM jsonb_array_elements(trace) t WHERE t->>'step' = 'ROWS_READY') AS rows_ready_ms
         FROM kavach.query_log WHERE query_id = $1`, [r.body.queryId]);
    expect(log.rows[0].outcome).toBe(OUTCOME_ANSWERED);
    expect(log.rows[0].rows_ready_ms).toBe(r.body.rowsReadyMs);
    expect(Number(log.rows[0].latency_ms)).toBeGreaterThanOrEqual(log.rows[0].rows_ready_ms);
  });

  it("AT-FR004-20 (amended): rationale fails after rows were sent → result 503 LLM_UNAVAILABLE without rows / answer; logged LLM_UNAVAILABLE", async () => {
    const g = gatedRationale(true);
    on.gw.setScript(g.script);
    const { cookie } = await login(on, PERSONA["P-AN-GNT"]);
    const r = await ask(on, cookie, { question: "List five FIRs" });
    expect(r.status).toBe(202);
    g.go();
    const f = await result(on, r.body.queryId, cookie);
    expect(f.statusCode).toBe(503);
    const e = f.json();
    expect(e).toMatchObject({ error: CODE_LLM_UNAVAILABLE, details: { queryId: r.body.queryId } });
    for (const k of ["sql", "rows", "answer", "rationale"]) expect(e).not.toHaveProperty(k);
    const log = await on.kavach.query("SELECT outcome, answer, rationale, sql_text FROM kavach.query_log WHERE query_id = $1", [r.body.queryId]);
    expect(log.rows[0]).toMatchObject({ outcome: CODE_LLM_UNAVAILABLE, answer: null, rationale: null, sql_text: LIST_FIRS });
    // the stored record (kavachGetQuery fallback) says LLM_UNAVAILABLE too — never an answer
    const stored = await on.app.inject({ method: "GET", url: `/api/v1/query/${r.body.queryId}`, headers: { cookie } });
    expect(stored.json().outcome).toBe(CODE_LLM_UNAVAILABLE);
  });

  it("authz on the result (AUTH-KAV-QUERY-004): 401 no session, 403 admin, 403 no scope, 404 another officer / unknown id; owner 200", async () => {
    const g = gatedRationale();
    on.gw.setScript(g.script);
    const me = await login(on, PERSONA["P-AN-GNT"]);
    const r = await ask(on, me.cookie, { question: "List five FIRs" });
    expect(r.status).toBe(202);
    const id = r.body.queryId as string;
    const anon = await result(on, id, undefined, 0);
    expect(anon.statusCode).toBe(401);
    const admin = await ssoLogin(on, PERSONA["P-ADMIN"]);
    const a = await result(on, id, admin.cookie, 0);
    expect([a.statusCode, a.json().error]).toEqual([403, CODE_FORBIDDEN]);
    const nopost = await mintedSession(on, `sp_nopost_${randomUUID().slice(0, 6)}`, ["ap_officer", "sp"], []);
    const n = await result(on, id, nopost.cookie, 0);
    expect([n.statusCode, n.json().error]).toEqual([403, CODE_SCOPE]);
    const other = await login(on, PERSONA["P-AN-KRS"]);
    const o = await result(on, id, other.cookie, 0);
    expect([o.statusCode, o.json().error]).toEqual([404, CODE_NOT_FOUND]);
    // the same user id under another posting (scope changed) cannot collect it either
    const moved = await mintedSession(on, me.userId, ["analyst"], [PERSONA["P-AN-KRS"].paths[0]]);
    const m = await result(on, id, moved.cookie, 0);
    expect([m.statusCode, m.json().error]).toEqual([404, CODE_NOT_FOUND]);
    const u = await result(on, randomUUID(), me.cookie, 0);
    expect([u.statusCode, u.json().error]).toEqual([404, CODE_NOT_FOUND]);
    g.go();
    expect((await result(on, id, me.cookie)).statusCode).toBe(200);
  });

  it("a question rejected before EXECUTE answers the POST directly (422, no 202)", async () => {
    on.gw.setScript(sqlScript(["DELETE FROM cctns.t_fir_registration"]));
    const { cookie } = await login(on, PERSONA["P-AN-GNT"]);
    const r = await ask(on, cookie, { question: "Remove all FIRs" });
    expect(r.status).toBe(422);
  });
});
