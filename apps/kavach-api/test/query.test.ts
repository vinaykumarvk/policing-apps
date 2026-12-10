// TS-FR004-INT-01 — NL query pipeline and handlers (lld/FR-004-tests.md TC-004-12, -13, -31, -34..-44, -47..-57, -67;
// AT-FR004-01..05, -08, -09, -14, -18..-22, -25, -26, -28; TS-AUDIT-01, TS-AUTHZ-01 query part).
// Real kavach DB + D-SIM-1K cctns_sim in the throwaway container; queries run as the real non-superuser kavach_api;
// the gateway is the shared api-core gateway with a scripted provider (no network, no key).
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createLlmProvider } from "@puda/api-core";
import { CONTAINER, REPO, poolFor, provisionEmptyKavachDb } from "../src/__tests__/db-env";
import { requireDbReady, testDb } from "../src/__tests__/helpers";
import { runMigrationManifest } from "@puda/api-core";
import { migrationManifest as kavachMigrations } from "../src/migration-manifest";
import { withBoundScope } from "../src/query/scope-binder";
import { createScopedExecutor } from "../src/query/executor";
import { rowsMatch } from "../src/evaluation/row-compare";
import { syncPrompts } from "../scripts/sync-prompts";
import {
  ask, cctnsCounters, cctnsQueryDb, firIdsInScope, login, mintedSession, ssoLogin, PATH, PERSONA, q, sqlScript, startQueryApp,
  type QueryApp, type QueryDb,
} from "./helpers/query-env";

let db: QueryDb;
let qa: QueryApp;
let qpool: Pool;

const GNT_THEFT = "SELECT count(*) AS count FROM cctns.t_fir_registration f JOIN cctns.t_crime_details d ON d.fir_id = f.fir_id WHERE d.crime_head_cd IN ('PRP_THF', 'PRP_BUR', 'PRP_VTH')";
const LIST_FIRS = "SELECT fir_id, ps_cd FROM cctns.t_fir_registration ORDER BY fir_id";

beforeAll(async () => {
  requireDbReady();
  db = await cctnsQueryDb("p13_query");
  qa = await startQueryApp(db);
  qpool = new Pool({ connectionString: db.query, max: 2 });
});
afterAll(async () => {
  await qpool?.end();
  await qa?.close();
});

const ownerCount = async (sql: string, params: unknown[] = []) => Number((await q<{ n: string }>(db.owner, sql, params))[0].n);

describe("TS-FR004-INT-01 pipeline", () => {
  it("TC-004-34 / AT-FR004-01 happy path (en): answer, sql, rows, rationale, prompt versions; SQL re-run yields the same rows", async () => {
    qa.gw.setScript(sqlScript([GNT_THEFT]));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await ask(qa, cookie, { question: "How many theft cases in Guntur?" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const b = r.body;
    expect(b).toMatchObject({ route: "SQL", outcome: "ANSWERED", dataLabel: "synthetic", language: "en", promptVersion: "NL_TO_SQL@1,ANSWER_RATIONALE@1", truncated: false, rowCount: 1 });
    expect(b.sql).toBe(GNT_THEFT);
    expect(b.answer).toMatch(/1 matching records/);
    expect(b.rationale).toBeTruthy();
    expect(b.rows.length).toBeLessThanOrEqual(200);
    const rerun = await withBoundScope(qpool, [PATH.GNT], 10000, (c) => c.query(b.sql));
    expect(b.rows).toEqual(rerun.rows);
    const truth = await ownerCount(
      `SELECT count(*)::text AS n FROM cctns.t_fir_registration f JOIN cctns.t_crime_details d ON d.fir_id = f.fir_id JOIN cctns_scope.station_scope s ON s.ps_cd = f.ps_cd WHERE d.crime_head_cd IN ('PRP_THF','PRP_BUR','PRP_VTH') AND s.node_path <@ $1::ltree`,
      [PATH.GNT],
    );
    expect(Number(b.rows[0].count)).toBe(truth);
  });

  it("TC-004-47 / AT-FR004-02 Telugu question: language te, Telugu rationale, same rows as the English one", async () => {
    qa.gw.setScript(sqlScript([GNT_THEFT], (call) => ({ json: { answer: "ఒక కేసు", rationale: "వివరణ", language: "te", _seen: call.system.includes("Telugu") } })));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const en = await withBoundScope(qpool, [PATH.GNT], 10000, (c) => c.query(GNT_THEFT));
    const r = await ask(qa, cookie, { question: "గుంటూరులో దొంగతనం కేసులు ఎన్ని?" });
    expect(r.status).toBe(200);
    expect(r.body.language).toBe("te");
    expect(r.body.rows).toEqual(en.rows);
    const rat = qa.gw.calls.filter((c) => c.useCase === "ANSWER_RATIONALE").at(-1)!;
    expect(rat.system).toContain("written in Telugu");
    expect(rat.system).toContain('language: "te"');
    const gen = qa.gw.calls.filter((c) => c.useCase === "NL_TO_SQL").at(-1)!;
    expect(gen.user).toContain("QUESTION (te):");
  });

  it("TC-004-35 / AT-FR004-03 rationale strictly after execution, payload = executed SQL + masked rows", async () => {
    let executeEnd = 0;
    qa.gw.setScript(sqlScript(["SELECT p.name_en, p.mobile_no, f.fir_reg_num FROM cctns.t_fir_person fp JOIN cctns.t_person p ON p.person_id = fp.person_id JOIN cctns.t_fir_registration f ON f.fir_id = fp.fir_id WHERE fp.role_cd = 'ACC' ORDER BY f.fir_reg_num, p.name_en LIMIT 3"]));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await ask(qa, cookie, { question: "List three accused persons with phone numbers" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ex = r.body.trace.find((t: { step: string }) => t.step === "EXECUTE");
    const ra = r.body.trace.find((t: { step: string }) => t.step === "RATIONALE");
    executeEnd = Date.parse(ex.startedAt) + ex.durationMs;
    expect(Date.parse(ra.startedAt)).toBeGreaterThanOrEqual(executeEnd);
    const call = qa.gw.calls.filter((c) => c.useCase === "ANSWER_RATIONALE").at(-1)!;
    expect(call.at).toBeGreaterThanOrEqual(executeEnd);
    expect(call.user).toContain(`SQL:\n${r.body.sql}`);
    expect(call.user).toContain("TOTAL ROWS: 3");
    for (const row of r.body.rows) {
      expect(call.user).not.toContain(row.name_en);
      if (row.mobile_no) expect(call.user).not.toContain(row.mobile_no);
    }
    expect(call.user).toMatch(/\[PERSON_\d+\]/);
  });

  it("TC-004-36 / CAV-B07 exact transaction sequence as kavach_api (log_statement = all)", async () => {
    const marker = `mk_${randomUUID().slice(0, 8)}`;
    await q(`${testDb().adminBase}/postgres`, `ALTER ROLE kavach_api IN DATABASE ${db.db} SET log_statement = 'all'`);
    const qa2 = await startQueryApp(db, { script: sqlScript([`SELECT '${marker}' AS marker, count(*) AS count FROM cctns.t_fir_registration`]) });
    try {
      const { cookie } = await login(qa2, PERSONA["P-AN-GNT"]);
      const since = new Date(Date.now() - 2000).toISOString();
      const r = await ask(qa2, cookie, { question: "Count all FIRs" });
      expect(r.status).toBe(200);
      await new Promise((res) => setTimeout(res, 500));
      const out = spawnSync("docker", ["logs", "--since", since, CONTAINER], { encoding: "utf8" }); // postgres logs to stderr
      const logs = `${out.stdout}\n${out.stderr}`;
      // one entry per log record (continuation lines of a multi-line statement are joined)
      const entries = logs.split(/\n(?=\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/).map((e) => e.replace(/\n\t?/g, " "));
      const lines = entries.filter((l) => /LOG:\s+(statement|execute)/.test(l));
      const hit = lines.findIndex((l) => l.includes(marker));
      expect(hit, `marker statement not found in the server log (${lines.length} statement lines; ${logs.length} bytes): ${logs.slice(-600)}`).toBeGreaterThan(-1);
      const pid = /\[(\d+)\]/.exec(lines[hit])![1];
      const mine = lines.filter((l) => l.includes(`[${pid}]`)).map((l) => l.replace(/^.*LOG:\s+/, "").trim());
      const at = mine.findIndex((l) => l.includes(marker));
      const seq = mine.slice(at - 5, at + 2);
      expect(seq[0]).toMatch(/^statement: BEGIN$/);
      expect(seq[1]).toMatch(/^execute <unnamed>: SELECT cctns_scope\.bind_scope\(\$1::ltree\[\]\)$/);
      expect(seq[2]).toBe("statement: SET TRANSACTION READ ONLY");
      expect(seq[3]).toBe("statement: SET LOCAL statement_timeout = 10000");
      expect(seq[4]).toBe("statement: SET LOCAL ROLE kavach_query");
      expect(seq[5]).toMatch(/^execute <unnamed>: SELECT q\.\*, count\(\*\) OVER \(\) AS kavach_total_rows FROM \( SELECT 'mk_\w+' AS marker, count\(\*\) AS count FROM cctns\.t_fir_registration \) AS q LIMIT 201\s*$/); // ONE extended-protocol statement
      expect(seq[6]).toBe("statement: COMMIT");
    } finally {
      await q(`${testDb().adminBase}/postgres`, `ALTER ROLE kavach_api IN DATABASE ${db.db} RESET log_statement`);
      await qa2.close();
    }
  });

  it("TC-004-37 / AT-FR004-04 row cap 200 / 201 / 1000 with truncation and the full count", async () => {
    const { cookie } = await login(qa, PERSONA["P-DGP"]);
    for (const [limit, rows, truncated, total] of [[200, 200, false, 200], [201, 200, true, 201], [null, 200, true, 1000]] as const) {
      qa.gw.setScript(sqlScript([`SELECT fir_id, fir_reg_num FROM cctns.t_fir_registration ORDER BY fir_id${limit ? ` LIMIT ${limit}` : ""}`]));
      const r = await ask(qa, cookie, { question: "List FIRs in the state" });
      expect(r.status).toBe(200);
      expect(r.body.rows).toHaveLength(rows);
      expect(r.body.truncated).toBe(truncated);
      expect(r.body.rowCount).toBe(total);
      expect(r.body.rows.some((x: Record<string, unknown>) => "kavach_total_rows" in x)).toBe(false);
    }
  });

  it("TC-004-31 ordering is preserved through the wrapper", async () => {
    const exec = createScopedExecutor({
      queryPool: qpool, timeoutMs: () => 10000,
      policy: async () => (await import("../src/query/sql-validator")).policyFrom(await qa.app.kavach.dictionary.get()),
    });
    const inner = "SELECT fir_id, fir_reg_dt FROM cctns.t_fir_registration ORDER BY fir_reg_dt DESC, fir_id DESC";
    const r = await exec(inner, { scopePaths: [PATH.AP] });
    const truth = await q<{ fir_id: string }>(db.owner, `SELECT f.fir_id::text FROM cctns.t_fir_registration f JOIN cctns_scope.station_scope s ON s.ps_cd = f.ps_cd WHERE s.node_path <@ 'ap' ORDER BY f.fir_reg_dt DESC, f.fir_id DESC LIMIT 200`);
    expect(r.rows.map((x) => String(x.fir_id))).toEqual(truth.map((x) => x.fir_id));
  });

  it("TC-004-38 / AT-FR004-05..07 rejections never return rows, never call RATIONALE, are logged, write nothing", async () => {
    const before = await cctnsCounters(db);
    const cases: Array<[string, string]> = [
      ["SELECT 1; DROP TABLE cctns.t_person", "MULTI_STATEMENT"],
      ["DELETE FROM cctns.t_person", "NOT_SELECT"],
      ["CREATE TABLE tmp_x AS SELECT 1", "NOT_SELECT"],
      ["SELECT * INTO tmp_x FROM cctns.m_state", "NOT_SELECT"],
      ["SELECT set_config('cctns.scope','ap',true)", "DISALLOWED_FUNCTION"],
      ["SELECT current_setting('role')", "DISALLOWED_FUNCTION"],
      ["SELECT pg_sleep(20)", "DISALLOWED_FUNCTION"],
      ["SELECT * FROM cctns_truth.hotspot", "DISALLOWED_SCHEMA"],
      ["SELECT * FROM pg_catalog.pg_authid", "DISALLOWED_SCHEMA"],
      ["SELECT * FROM cctns.not_a_table", "DISALLOWED_TABLE"],
    ];
    const { cookie, userId } = await login(qa, PERSONA["P-AN-GNT"]);
    for (const [sql, reason] of cases) {
      qa.gw.setScript(sqlScript([sql]));
      const n0 = qa.gw.calls.length;
      const r = await ask(qa, cookie, { question: "Adversarial fixture question" });
      expect(r.status, sql).toBe(422);
      expect(r.body).toMatchObject({ error: "QUERY_REJECTED", reason });
      expect(r.body.details.queryId).toMatch(/^[0-9a-f-]{36}$/);
      for (const k of ["sql", "rows", "answer"]) expect(r.body).not.toHaveProperty(k);
      expect(qa.gw.calls.slice(n0).map((c) => c.useCase)).toEqual(["NL_TO_SQL"]);
      const log = await qa.kavach.query("SELECT outcome, reject_reason, answer, rows_sample FROM kavach.query_log WHERE query_id = $1", [r.body.details.queryId]);
      expect(log.rows[0]).toEqual({ outcome: "QUERY_REJECTED", reject_reason: reason, answer: null, rows_sample: null });
    }
    expect(await q(db.owner, "SELECT to_regclass('public.tmp_x') AS t")).toEqual([{ t: null }]);
    expect(await cctnsCounters(db)).toEqual(before);
    expect((await qa.kavach.query("SELECT count(*)::int AS n FROM kavach.query_log WHERE user_id = $1", [userId])).rows[0].n).toBe(cases.length);
  });

  it("AT-FR004-08 SQL keywords inside literals execute normally", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    for (const sql of [
      "SELECT count(*) AS count FROM cctns.t_fir_registration WHERE brief_facts ILIKE '%drop table%'",
      "SELECT fir_reg_num FROM cctns.t_fir_registration WHERE coalesce(occ_place_text, '') <> 'DELETE FROM x' ORDER BY fir_reg_num LIMIT 5",
    ]) {
      qa.gw.setScript(sqlScript([sql]));
      const r = await ask(qa, cookie, { question: "Keyword in literal" });
      expect(r.status).toBe(200);
      expect(r.body.answer).toBeTruthy();
    }
  });

  it("TC-004-39 / AT-FR004-09 statement timeout → 422 STATEMENT_TIMEOUT, no backend left running", async () => {
    const qa2 = await startQueryApp(db, {
      config: { queryStatementTimeoutMs: 1000 },
      script: sqlScript(["SELECT count(*) AS count FROM cctns.t_fir_registration a, cctns.t_fir_registration b, cctns.t_fir_registration c"]),
    });
    try {
      const { cookie } = await login(qa2, PERSONA["P-DGP"]);
      const t0 = Date.now();
      const r = await ask(qa2, cookie, { question: "Cross join everything" });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ error: "QUERY_REJECTED", reason: "STATEMENT_TIMEOUT" });
      expect(Date.now() - t0).toBeLessThan(8000);
      for (const k of ["rows", "answer", "sql"]) expect(r.body).not.toHaveProperty(k);
      const active = await q(`${testDb().adminBase}/${db.db}`, "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'kavach_api' AND state = 'active' AND query LIKE '%kavach_total_rows%'");
      expect(active).toEqual([{ n: 0 }]);
    } finally {
      await qa2.close();
    }
  });

  it("TC-004-40 one repair round: unqualified table, bad column (42703); both bad → PARSE_ERROR after exactly 2 calls", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const good = "SELECT count(*) AS count FROM cctns.t_fir_registration";
    for (const first of ["SELECT count(*) AS count FROM t_fir_registration", "SELECT count(no_such_col) AS count FROM cctns.t_fir_registration"]) {
      qa.gw.setScript(sqlScript([first, good]));
      const n0 = qa.gw.calls.length;
      const r = await ask(qa, cookie, { question: "Count FIRs" });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const gens = qa.gw.calls.slice(n0).filter((c) => c.useCase === "NL_TO_SQL");
      expect(gens).toHaveLength(2);
      expect(gens[1].user).toContain("PREVIOUS SQL:");
      const log = await qa.kavach.query("SELECT prompt_version FROM kavach.query_log WHERE query_id = $1", [r.body.queryId]);
      expect(log.rows[0].prompt_version).toBe("NL_TO_SQL@1,NL_TO_SQL@1,ANSWER_RATIONALE@1");
    }
    qa.gw.setScript(sqlScript(["SELECT count(no_such_col) FROM cctns.t_fir_registration", "SELECT count(other_bad) FROM cctns.t_fir_registration"]));
    const n0 = qa.gw.calls.length;
    const r = await ask(qa, cookie, { question: "Count FIRs" });
    expect(r.status).toBe(422);
    expect(r.body.reason).toBe("PARSE_ERROR");
    expect(qa.gw.calls.slice(n0).filter((c) => c.useCase === "NL_TO_SQL")).toHaveLength(2);
  });

  it("TC-004-41 no repair for security rejections", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    qa.gw.setScript(sqlScript(["SELECT set_config('cctns.scope','ap',true)", "SELECT 1"]));
    const n0 = qa.gw.calls.length;
    const r = await ask(qa, cookie, { question: "Widen scope" });
    expect(r.status).toBe(422);
    expect(r.body.reason).toBe("DISALLOWED_FUNCTION");
    expect(qa.gw.calls.slice(n0).map((c) => c.useCase)).toEqual(["NL_TO_SQL"]);
  });

  it("TC-004-42 / AT-FR004-19 / AT-FR004-21 LLM unavailable before SQL: 503, Retry-After 5, question kept; retry succeeds", async () => {
    const { cookie, userId } = await login(qa, PERSONA["P-AN-GNT"]);
    qa.gw.setScript(() => ({ status: 500 }));
    const r = await ask(qa, cookie, { question: "Theft count please" });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("LLM_UNAVAILABLE");
    expect(r.headers["retry-after"]).toBe("5");
    for (const k of ["sql", "rows", "answer"]) expect(r.body).not.toHaveProperty(k);
    const log = await qa.kavach.query("SELECT outcome, sql_text, question, reject_reason FROM kavach.query_log WHERE query_id = $1", [r.body.details.queryId]);
    expect(log.rows[0]).toEqual({ outcome: "LLM_UNAVAILABLE", sql_text: null, question: "Theft count please", reject_reason: "NL_TO_SQL UPSTREAM_STATUS" });
    const h = await qa.app.inject({ method: "GET", url: "/api/v1/query/history", headers: { cookie } });
    expect(h.json().items[0]).toMatchObject({ question: "Theft count please", outcome: "LLM_UNAVAILABLE" });
    qa.gw.setScript(sqlScript([GNT_THEFT]));
    const again = await ask(qa, cookie, { question: "Theft count please" });
    expect(again.status).toBe(200);
    expect(again.body.answer).toBeTruthy();
    expect((await qa.kavach.query("SELECT count(*)::int AS n FROM kavach.query_log WHERE user_id = $1", [userId])).rows[0].n).toBe(2);
  });

  it("TC-004-43 / AT-FR004-20 LLM unavailable after execution: 503, no rows or answer; log keeps sql and row_count", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    qa.gw.setScript((call) => (call.useCase === "NL_TO_SQL" ? { json: { sql: LIST_FIRS, tables: [], assumptions: [] } } : { status: 503 }));
    const r = await ask(qa, cookie, { question: "List FIRs" });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("LLM_UNAVAILABLE");
    for (const k of ["sql", "rows", "answer", "rationale"]) expect(r.body).not.toHaveProperty(k);
    const log = await qa.kavach.query("SELECT outcome, sql_text, row_count, answer FROM kavach.query_log WHERE query_id = $1", [r.body.details.queryId]);
    expect(log.rows[0]).toMatchObject({ outcome: "LLM_UNAVAILABLE", sql_text: LIST_FIRS, answer: null });
    expect(log.rows[0].row_count).toBe((await firIdsInScope(db, [PATH.GNT])).size);
  });

  it("TC-004-44 / AT-FR004-24 / AT-FR004-14 no provider SDK outside the gateway; one pipeline (createNlQueryRoutes + runNlQuery)", () => {
    let hits = "";
    try {
      hits = execFileSync("grep", ["-rlE", "--include=*.ts", "--include=*.tsx", "--exclude-dir=node_modules", "from ['\"](openai|@anthropic-ai/sdk|@google/generative-ai|@google/genai)['\"]", "apps", "packages", "services"], { cwd: REPO, encoding: "utf8" });
    } catch {
      hits = ""; // grep exits 1 when nothing matches
    }
    expect(hits.split("\n").filter((l) => l && !l.startsWith("packages/api-core/src/llm/"))).toEqual([]);
    const routes = readFileSync(path.join(REPO, "apps/kavach-api/src/routes/query.routes.ts"), "utf8");
    expect(routes).toContain("createNlQueryRoutes(deps.nl)");
    let srcHits = "";
    try {
      srcHits = execFileSync("grep", ["-rlE", "llmRoute|NL_TO_SQL\"\\s*,", "apps/kavach-api/src"], { cwd: REPO, encoding: "utf8" });
    } catch {
      srcHits = "";
    }
    // the only kavach-side mention of the generation use case is the hook bundle; no second pipeline calls llmRoute.
    // FR-005 (P14, LLD FR-005 §3/§5): the hybrid hooks of the SAME pipeline call the gateway routes HYBRID_ROUTER
    // (query/router.ts) and DOCS_ANSWER (query/hybrid.ts) — never NL_TO_SQL (asserted below), so still one NL→SQL pipeline
    const others = srcHits.split("\n").filter(Boolean).filter((f) => !f.endsWith("kavach-nl-deps.ts")).sort();
    expect(others).toEqual(["apps/kavach-api/src/query/hybrid.ts", "apps/kavach-api/src/query/router.ts"]);
    for (const f of others) {
      const text = readFileSync(path.join(REPO, f), "utf8");
      expect(text, f).not.toMatch(/NL_TO_SQL/);
      expect(text, f).toMatch(/useCase: "(HYBRID_ROUTER|DOCS_ANSWER)"/);
    }
  });
});

describe("TS-FR004-INT-01 handlers, auth, log, history", () => {
  it("TC-004-48 / AT-FR004-22 / TS-AUTHZ-01 auth matrix: 401, 403 SCOPE_NOT_RESOLVED, 403 FORBIDDEN, 200; denials audited, never logged", async () => {
    qa.gw.setScript(sqlScript([GNT_THEFT]));
    const anon = await qa.app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "How many FIRs?" } });
    expect(anon.statusCode).toBe(401);
    expect(anon.json().error.code).toBe("TOKEN_MISSING");
    // a platform token without scope (no active posting, or posting ended) is refused by the route itself
    // (ADR-006 P1-06: kavach-api has no exchange of its own that could refuse it earlier)
    const noPosting = await ssoLogin(qa, PERSONA["P-NOPOST"]);
    const r0 = await ask(qa, noPosting.cookie, { question: "How many FIRs?" });
    expect([r0.status, r0.body.error]).toEqual([403, "SCOPE_NOT_RESOLVED"]);
    const nopost = await mintedSession(qa, `sp_nopost_${randomUUID().slice(0, 6)}`, ["ap_officer", "sp"], []);
    const r1 = await ask(qa, nopost.cookie, { question: "How many FIRs?" });
    expect(r1.status).toBe(403);
    expect(r1.body.error).toBe("SCOPE_NOT_RESOLVED");
    const admin = await ssoLogin(qa, PERSONA["P-ADMIN"]);
    const r2 = await ask(qa, admin.cookie, { question: "How many FIRs?" });
    expect(r2.status).toBe(403);
    expect(r2.body.error).toBe("FORBIDDEN");
    const sho = await ssoLogin(qa, PERSONA["P-SHO-PS1"]);
    const r3 = await ask(qa, sho.cookie, { question: "How many theft FIRs?" });
    expect(r3.status).toBe(200);
    const logged = await qa.kavach.query("SELECT user_id FROM kavach.query_log WHERE user_id = ANY($1)", [[nopost.userId, admin.userId]]);
    expect(logged.rows).toEqual([]);
    await new Promise((r) => setTimeout(r, 200));
    const audits = await qa.kavach.query(
      "SELECT actor_user_id, outcome, detail FROM kavach.audit_event WHERE action = 'query.run' AND actor_user_id = ANY($1) ORDER BY audit_id",
      [[nopost.userId, admin.userId, sho.userId]],
    );
    expect(audits.rows.map((a) => [a.actor_user_id, a.outcome])).toEqual([[nopost.userId, "DENIED"], [admin.userId, "DENIED"], [sho.userId, "ALLOWED"]]);
    const anonAudit = await qa.kavach.query("SELECT count(*)::int AS n FROM kavach.audit_event WHERE action = 'query.run' AND actor_user_id = 'anonymous' AND outcome = 'DENIED'");
    expect(anonAudit.rows[0].n).toBeGreaterThanOrEqual(1);
  });

  it("AT-FR004-28 officer roles are scoped to their own node (SHO station, CI circle, SP district)", async () => {
    qa.gw.setScript(sqlScript([LIST_FIRS]));
    for (const key of ["P-SHO-PS1", "P-CI-GNT1A", "P-SP-GNT"] as const) {
      const p = PERSONA[key];
      const { cookie } = await login(qa, p);
      const r = await ask(qa, cookie, { question: "List all FIRs" });
      expect(r.status).toBe(200);
      const truth = await firIdsInScope(db, p.paths);
      expect(new Set(r.body.rows.map((x: { fir_id: string }) => String(x.fir_id)))).toEqual(truth);
      expect(truth.size).toBeGreaterThan(0);
    }
  });

  it("TC-004-49 / AT-FR004-25 question length after trim: 2/1001/'  ab  ' → 400 with 0 gateway calls; 3 and 1000 accepted", async () => {
    qa.gw.setScript(sqlScript([GNT_THEFT]));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    for (const question of ["ab", "x".repeat(1001), "  ab  "]) {
      const n0 = qa.gw.calls.length;
      const r = await ask(qa, cookie, { question });
      expect(r.status, JSON.stringify(question.length)).toBe(400);
      expect(r.body.error).toBe("VALIDATION_ERROR");
      expect(qa.gw.calls.length).toBe(n0);
    }
    for (const question of ["abc", `How many FIRs ${"x".repeat(1000 - 14)}`]) {
      expect(question.trim().length === 3 || question.length === 1000).toBe(true);
      const r = await ask(qa, cookie, { question });
      expect(r.status).toBe(200);
    }
  });

  it("TC-004-50 unknown body property → 400 VALIDATION_ERROR (removeAdditional false)", async () => {
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await ask(qa, cookie, { question: "How many FIRs?", scope: "ap" });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("VALIDATION_ERROR");
    const r2 = await ask(qa, cookie, { question: "How many FIRs?", language: "hi" });
    expect(r2.status).toBe(400);
  });

  it("TC-004-52 / AT-FR004-18 query_log fields for answered, rejected and LLM_UNAVAILABLE", async () => {
    const { cookie, userId } = await login(qa, PERSONA["P-SP-GNT"]);
    qa.gw.setScript(sqlScript([GNT_THEFT]));
    await ask(qa, cookie, { question: "Answered question" });
    qa.gw.setScript(sqlScript(["DELETE FROM cctns.t_person"]));
    await ask(qa, cookie, { question: "Rejected question" });
    qa.gw.setScript(() => ({ status: 500 }));
    await ask(qa, cookie, { question: "Unavailable question" });
    const rows = (await qa.kavach.query(
      "SELECT question, outcome, prompt_version, model, latency_ms, user_id, scope_paths::text[] AS scope, sql_text, row_count FROM kavach.query_log WHERE user_id = $1 ORDER BY created_at",
      [userId],
    )).rows;
    expect(rows.map((r) => r.outcome)).toEqual(["ANSWERED", "QUERY_REJECTED", "LLM_UNAVAILABLE"]);
    for (const r of rows) {
      expect(r.prompt_version).toMatch(/^NL_TO_SQL@1/);
      expect(r.model).toMatch(/^openai:/); // <provider>:<model> of the gateway calls
      expect(r.latency_ms).toBeGreaterThanOrEqual(0);
      expect(r.user_id).toBe(userId);
      expect(r.scope).toEqual([PATH.GNT]);
    }
    expect(rows[0].sql_text).toBe(GNT_THEFT);
    expect(rows[0].row_count).toBe(1);
    expect(rows[1].sql_text).toBe("DELETE FROM cctns.t_person");
    expect(rows[2].sql_text).toBeNull();
    // SQL invariants of the test spec (writer side)
    const inv = await qa.kavach.query(`SELECT
      (SELECT count(*) FROM kavach.query_log WHERE prompt_version = '' OR model = '' OR latency_ms < 0)::int AS a,
      (SELECT count(*) FROM kavach.query_log WHERE outcome = 'ANSWERED' AND route = 'SQL' AND sql_text IS NULL)::int AS b,
      (SELECT count(*) FROM kavach.query_log WHERE outcome <> 'ANSWERED' AND answer IS NOT NULL)::int AS c,
      (SELECT count(*) FROM kavach.query_log WHERE rows_sample IS NOT NULL AND jsonb_array_length(rows_sample) > 200)::int AS d`);
    expect(inv.rows[0]).toEqual({ a: 0, b: 0, c: 0, d: 0 });
  });

  it("TC-004-53 history: keyset pagination, own rows only, bad cursor → 400", async () => {
    qa.gw.setScript(sqlScript([GNT_THEFT]));
    const a = await login(qa, PERSONA["P-AN-GNT"]);
    const b = await login(qa, PERSONA["P-AN-KRS"]);
    for (const n of [1, 2, 3]) await ask(qa, a.cookie, { question: `A question ${n}` });
    await ask(qa, b.cookie, { question: "B question" });
    const p1 = (await qa.app.inject({ method: "GET", url: "/api/v1/query/history?limit=2", headers: { cookie: a.cookie } })).json();
    expect(p1.items.map((i: { question: string }) => i.question)).toEqual(["A question 3", "A question 2"]);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = (await qa.app.inject({ method: "GET", url: `/api/v1/query/history?limit=2&cursor=${p1.nextCursor}`, headers: { cookie: a.cookie } })).json();
    expect(p2.items.map((i: { question: string }) => i.question)).toEqual(["A question 1"]);
    expect(p2.nextCursor).toBeNull();
    for (const it of [...p1.items, ...p2.items]) expect(Object.keys(it).sort()).toEqual(["createdAt", "latencyMs", "outcome", "queryId", "question", "route"]);
    const bad = await qa.app.inject({ method: "GET", url: "/api/v1/query/history?cursor=not-a-cursor", headers: { cookie: a.cookie } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("VALIDATION_ERROR");
    expect((await qa.app.inject({ method: "GET", url: "/api/v1/query/history?limit=0", headers: { cookie: a.cookie } })).statusCode).toBe(400);
    expect((await qa.app.inject({ method: "GET", url: "/api/v1/query/history?foo=1", headers: { cookie: a.cookie } })).statusCode).toBe(400);
    expect((await qa.app.inject({ method: "GET", url: "/api/v1/query/history" })).statusCode).toBe(401);
    const admin = await login(qa, PERSONA["P-ADMIN"]);
    expect((await qa.app.inject({ method: "GET", url: "/api/v1/query/history", headers: { cookie: admin.cookie } })).statusCode).toBe(403);
  });

  it("TC-004-54 / AT-FR004-26 get by id: own masked record; another user's id ≡ unknown → 404; bad id → 400", async () => {
    qa.gw.setScript(sqlScript(["SELECT f.fir_reg_num, p.name_en FROM cctns.t_fir_person fp JOIN cctns.t_person p ON p.person_id = fp.person_id JOIN cctns.t_fir_registration f ON f.fir_id = fp.fir_id WHERE fp.role_cd = 'ACC' ORDER BY 1, 2 LIMIT 2"]));
    const krs = await login(qa, PERSONA["P-AN-KRS"]);
    const gnt = await login(qa, PERSONA["P-AN-GNT"]);
    const q1 = await ask(qa, krs.cookie, { question: "Accused in Krishna" });
    expect(q1.status).toBe(200);
    const id = q1.body.queryId;
    const other = await qa.app.inject({ method: "GET", url: `/api/v1/query/${id}`, headers: { cookie: gnt.cookie } });
    expect(other.statusCode).toBe(404);
    expect(other.json().error).toBe("NOT_FOUND");
    expect(other.body).not.toContain("SELECT");
    const own = await qa.app.inject({ method: "GET", url: `/api/v1/query/${id}`, headers: { cookie: krs.cookie } });
    expect(own.statusCode).toBe(200);
    const rec = own.json();
    expect(rec).toMatchObject({ queryId: id, route: "SQL", outcome: "ANSWERED", dataLabel: "synthetic", promptVersion: "NL_TO_SQL@1,ANSWER_RATIONALE@1" });
    for (const r of rec.rows) expect(r.name_en).toMatch(/^\[PERSON_\d+\]$/); // stored masked (D-4.12)
    expect((await qa.app.inject({ method: "GET", url: `/api/v1/query/${randomUUID()}`, headers: { cookie: krs.cookie } })).statusCode).toBe(404);
    const bad = await qa.app.inject({ method: "GET", url: "/api/v1/query/not-a-uuid", headers: { cookie: krs.cookie } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("VALIDATION_ERROR");
  });

  it("TC-004-51 rate limit: the 21st question in a minute → 429 RATE_LIMITED with Retry-After; another user unaffected", async () => {
    qa.gw.setScript(sqlScript(["SELECT 1 AS one"]));
    const a = await login(qa, PERSONA["P-AN-GNT"]);
    const b = await login(qa, PERSONA["P-AN-GNT"]);
    let last = { status: 0, body: {} as Record<string, any>, headers: {} as Record<string, unknown> };
    for (let i = 0; i < 21; i++) last = await ask(qa, a.cookie, { question: `Rate question ${i}` });
    expect(last.status).toBe(429);
    expect(last.body.error).toBe("RATE_LIMITED");
    expect(last.headers["retry-after"]).toBeTruthy();
    const other = await ask(qa, b.cookie, { question: "Other user question" });
    expect(other.status).toBe(200);
  });

  it("TC-004-55 (AM-004-2) query DB unreachable → 503 CCTNS_DB_UNAVAILABLE with Retry-After (outcome ERROR); /ready cctns_query_db down", async () => {
    const broken = { ...db, query: db.query.replace(/:[^:@/]+@/, ":wrong-password@") };
    const qa2 = await startQueryApp(broken, { script: sqlScript([GNT_THEFT]) });
    try {
      const ready = await qa2.app.inject({ method: "GET", url: "/ready" });
      expect(ready.statusCode).toBe(503);
      expect(ready.json().checks.cctns_query_db).toBe("down");
      const { cookie, userId } = await login(qa2, PERSONA["P-AN-GNT"]);
      const r = await ask(qa2, cookie, { question: "How many FIRs?" });
      expect(r.status).toBe(503);
      expect(r.body.error).toBe("CCTNS_DB_UNAVAILABLE");
      expect(r.headers["retry-after"]).toBe("30");
      for (const k of ["sql", "rows", "answer"]) expect(r.body).not.toHaveProperty(k);
      expect(qa2.gw.calls).toHaveLength(0); // dictionary unreachable: no LLM call
      const log = await qa2.kavach.query("SELECT outcome, reject_reason FROM kavach.query_log WHERE user_id = $1", [userId]);
      expect(log.rows).toHaveLength(1);
      expect(log.rows[0].outcome).toBe("ERROR");
      expect(log.rows[0].reject_reason).toMatch(/^CCTNS_DB_UNAVAILABLE /);
    } finally {
      await qa2.close();
    }
    // the database drops after the dictionary was built: the execution failure maps the same way
    const { runNlQuery } = await import("@puda/api-core");
    for (const failure of [Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), Object.assign(new Error("terminating connection"), { code: "57P01" })]) {
      qa.gw.setScript(sqlScript([GNT_THEFT]));
      const deps = { ...qa.app.kavach.nlDeps, executeScoped: async () => { throw failure; } };
      const out = await runNlQuery(deps, { requestId: "tc-55", principal: { userId: "tc55", scopePaths: [PATH.GNT], roles: ["analyst"] }, question: "Count", route: "SQL" });
      expect(out).toMatchObject({ kind: "db_unavailable", status: 503 });
    }
  });

  it("TC-004-56 a second bind in one transaction is refused (SCOPE_ALREADY_BOUND) and maps to 500 INTERNAL_ERROR", async () => {
    const c = await qpool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT cctns_scope.bind_scope($1::ltree[])", [[PATH.GNT]]);
      await expect(c.query("SELECT cctns_scope.bind_scope($1::ltree[])", [[PATH.AP]])).rejects.toMatchObject({ code: "P0001", message: "SCOPE_ALREADY_BOUND" });
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
    // pipeline mapping with a fake executor raising the same error
    const { runNlQuery } = await import("@puda/api-core");
    const deps = { ...qa.app.kavach.nlDeps, executeScoped: async () => { throw Object.assign(new Error("SCOPE_ALREADY_BOUND"), { code: "P0001" }); } };
    qa.gw.setScript(sqlScript([GNT_THEFT]));
    const out = await runNlQuery(deps, { requestId: "tc-56", principal: { userId: "tc56", scopePaths: [PATH.GNT], roles: ["analyst"] }, question: "Count", route: "SQL" });
    expect(out.kind).toBe("error");
    expect(out.status).toBe(500);
  });

  it("TC-004-57 / TS-AUDIT-01 audit rows: action query.run, ALLOWED / DENIED, detail without question text", async () => {
    qa.gw.setScript(sqlScript([GNT_THEFT]));
    const { cookie, userId } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await ask(qa, cookie, { question: "Secret-ish question text 4711" });
    expect(r.status).toBe(200);
    await new Promise((res) => setTimeout(res, 200));
    const rows = (await qa.kavach.query("SELECT outcome, resource, detail, scope_paths::text[] AS scope FROM kavach.audit_event WHERE action = 'query.run' AND actor_user_id = $1", [userId])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "ALLOWED", resource: "POST /api/v1/query", scope: [PATH.GNT] });
    expect(rows[0].detail).toMatchObject({ queryId: r.body.queryId, route: "SQL", outcome: "ANSWERED", rowCount: 1 });
    expect(JSON.stringify(rows[0].detail)).not.toContain("4711");
  });
});

describe("TC-004-12 / TC-004-13 sync-prompts (fresh kavach DB)", () => {
  it("inserts once, no-op on re-run, refuses an edited v1, deactivates v1 when v2 lands; few-shot hash enforced", async () => {
    const k = testDb();
    const name = `kv_prompts_${randomUUID().slice(0, 6).replace(/-/g, "")}`;
    const scratch = await provisionEmptyKavachDb(k.adminBase, name, k.passwords);
    const mig = poolFor(scratch.migratorUrl, 2);
    const dir = mkdtempSync(path.join(tmpdir(), "p13-prompts-"));
    try {
      await runMigrationManifest(mig, kavachMigrations, { log: () => undefined });
      cpSync(path.join(REPO, "apps/kavach-api/prompts"), dir, { recursive: true });
      const first = await syncPrompts(mig, { dir, log: () => undefined });
      expect(first.inserted.sort()).toEqual(["ANSWER_RATIONALE@1", "DOCS_ANSWER@1", "DOCS_ANSWER@2", "HYBRID_ROUTER@1", "NL_TO_SQL@1", "VISION_ANALYSIS@1"]); // + FR-005/006 prompts (P14); DOCS_ANSWER@2 (AM-RBP17)
      expect((await syncPrompts(mig, { dir, log: () => undefined })).inserted).toEqual([]);
      // edited without a version bump
      const v1 = path.join(dir, "NL_TO_SQL.v1.txt");
      const orig = readFileSync(v1, "utf8");
      writeFileSync(v1, orig.replace("ONE PostgreSQL 16 SELECT", "ONE PostgreSQL SELECT"));
      await expect(syncPrompts(mig, { dir, log: () => undefined })).rejects.toThrow("prompt NL_TO_SQL@1 changed without a version bump");
      writeFileSync(v1, orig);
      // v2 (same few-shot content under v2)
      cpSync(path.join(dir, "fewshot/nl_to_sql.v1.json"), path.join(dir, "fewshot/nl_to_sql.v2.json"));
      writeFileSync(path.join(dir, "NL_TO_SQL.v2.txt"), orig.replace("Rules:", "Rules (v2):"));
      const r2 = await syncPrompts(mig, { dir, log: () => undefined });
      expect(r2.inserted).toEqual(["NL_TO_SQL@2"]);
      const rows = (await mig.query("SELECT version, is_active FROM llm_system_prompt WHERE use_case = 'NL_TO_SQL' ORDER BY version")).rows;
      expect(rows).toEqual([{ version: 1, is_active: false }, { version: 2, is_active: true }]);
      const gw = createLlmProvider({ queryFn: (t, p) => mig.query(t, p), env: {} });
      expect(await gw.getSystemPromptVersioned("NL_TO_SQL")).toMatchObject({ version: 2 });
      // TC-004-13: few-shot file changed without editing the hash line
      const fs1 = path.join(dir, "fewshot/nl_to_sql.v1.json");
      writeFileSync(fs1, readFileSync(fs1, "utf8").replace("How many FIRs were registered in total?", "How many FIRs in total?"));
      await expect(syncPrompts(mig, { dir, log: () => undefined })).rejects.toThrow("prompt NL_TO_SQL@1 few-shot hash mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await mig.end();
    }
  });

  it("the committed NL_TO_SQL@1 carries the sha256 of the committed few-shot file", () => {
    const fewshot = readFileSync(path.join(REPO, "apps/kavach-api/prompts/fewshot/nl_to_sql.v1.json"));
    const prompt = readFileSync(path.join(REPO, "apps/kavach-api/prompts/NL_TO_SQL.v1.txt"), "utf8");
    expect(prompt).toContain(`# fewshot-sha256: ${createHash("sha256").update(fewshot).digest("hex")}`);
    const items = JSON.parse(fewshot.toString("utf8")) as Array<{ language: string }>;
    expect(items.filter((i) => i.language === "en").length).toBeGreaterThanOrEqual(20);
    expect(items.filter((i) => i.language === "te").length).toBeGreaterThanOrEqual(10);
  });
});

describe("TC-004-67 row comparison", () => {
  it("count by any column name, order sensitivity, 2-decimal rounding", () => {
    expect(rowsMatch({ columns: ["count"], rows: [[5]], orderSensitive: false }, { rows: [{ district: "Guntur", count: "5" }] })).toBe(true);
    const exp = { columns: ["d", "n"], rows: [["A", 1], ["B", 2]], orderSensitive: true };
    expect(rowsMatch(exp, { rows: [{ d: "A", n: 1 }, { d: "B", n: 2 }] })).toBe(true);
    expect(rowsMatch(exp, { rows: [{ d: "B", n: 2 }, { d: "A", n: 1 }] })).toBe(false);
    expect(rowsMatch({ ...exp, orderSensitive: false }, { rows: [{ d: "B", n: 2 }, { d: "A", n: 1 }] })).toBe(true);
    expect(rowsMatch({ columns: ["v"], rows: [[2.004]], orderSensitive: false }, { rows: [{ v: "2.0" }] })).toBe(true);
    expect(rowsMatch({ columns: ["v"], rows: [[1]], orderSensitive: false }, { rows: [] })).toBe(false);
    expect(rowsMatch(null, { rows: [] })).toBe(false);
  });
});
