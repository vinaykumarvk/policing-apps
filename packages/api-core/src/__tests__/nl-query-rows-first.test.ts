/**
 * AM-NFR1-ROWSFIRST (proposed, operator-approved to build and measure 2026-12-07): rows first, explanation after, for
 * SQL-route questions in pipeline mode. Flag off (default) = today's behaviour; flag on = POST 202 provisional
 * (outcome EXPLAINING, answer / rationale null) as soon as EXECUTE finishes, final outcome from the long-poll
 * GET /api/v1/query/{queryId}/result (own question, same scope). AT-FR004-20 in spirit: a rationale failure after the
 * rows were sent ends LLM_UNAVAILABLE (503) — the rows are never turned into an answer.
 * Stub gateway (fetch spy) — no live LLM call, synthetic values.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { FastifyInstance } from "fastify";
import {
  createNlQueryRoutes, runNlQuery, RowsFirstRegistry,
  type NlQueryRouteDeps, type NlQueryLogEntry, type NlDictionary, type NlSqlValidation, type NlPrincipal, type NlAuditEntry,
  type NlProvisionalResponse, type NlQueryOutcome,
} from "../routes/nl-query-routes";
import type { LlmProvider } from "../llm/llm-provider";
import { makeStub, openAiReply, clearProviderEnv, type Scripted } from "./llm-test-stubs";

const PROMPTS = {
  NL_TO_SQL: { text: "SQL please. Functions: {{allowed_functions}}", version: 1 },
  ANSWER_RATIONALE: { text: "Explain in {{language_name}} ({{language_code}}).", version: 3 },
};
const ME: NlPrincipal = { userId: "sho.ps1", scopePaths: ["ap.r1.gnt.ps1"], roles: ["sho"] };
const OTHER: NlPrincipal = { userId: "sho.ps2", scopePaths: ["ap.r1.gnt.ps2"], roles: ["sho"] };
const ROWS = [{ name_en: "Synthetic Person", n: 3 }];
const OUTCOME_EXPLAINING = "EXPLAINING";
const OUTCOME_ANSWERED = "ANSWERED";
const CODE_LLM_UNAVAILABLE = "LLM_UNAVAILABLE";
const CODE_NOT_FOUND = "NOT_FOUND";
const CODE_AUTH = "AUTHENTICATION_REQUIRED";

const sqlReply = (sql: string) => openAiReply(JSON.stringify({ sql, tables: ["cctns.t_person"], assumptions: [] }));
const ratReply = (answer: string) => openAiReply(JSON.stringify({ answer, rationale: "Counted rows.", language: "en" }));
const dict = (): NlDictionary => ({
  state: "ready", problems: [], allowTerms: [], sha256: "abc", schemas: ["cctns"], tables: 3,
  render: ({ language }) => `DATA DICTIONARY (${language}): cctns.t_person(name_en PERSON)`,
  columnHints: () => ({ name_en: "PERSON_NAME" }),
});
const okValidator = (sql: string): NlSqlValidation => ({ ok: true, normalizedSql: sql.replace(/;\s*$/, "").trim(), tables: ["cctns.t_person"] });

/** A gate in front of ANSWER_RATIONALE: the test decides when the explanation call may go out. */
function gated(llm: LlmProvider) {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let started = false;
  const wrapped = {
    ...llm,
    llmRoute: (async (req: { useCase: string }) => {
      if (req.useCase === "ANSWER_RATIONALE") { started = true; await gate; }
      return (llm.llmRoute as (r: unknown) => Promise<unknown>)(req);
    }) as LlmProvider["llmRoute"],
  } as LlmProvider;
  return { llm: wrapped, release: () => open(), started: () => started };
}

function harness(replies: Scripted[], over: Partial<NlQueryRouteDeps> = {}) {
  const stub = makeStub({ prompts: PROMPTS, replies, maxRetries: 0 });
  const g = gated(stub.llm);
  const logs: NlQueryLogEntry[] = [];
  const audits: NlAuditEntry[] = [];
  const deps: NlQueryRouteDeps = {
    queryFn: async () => ({ rows: [], rowCount: 0 }),
    llmProvider: g.llm,
    dbSchemaContext: "",
    appId: "kavach",
    typedErrors: true, postExecutionRationale: true, requestSchema: "kavach", historyRoutes: "none", repairOnce: false, rowCap: 200,
    validateSql: okValidator,
    executeScoped: async () => ({ rows: ROWS, rowCount: ROWS.length, truncated: false }),
    dictionary: async () => dict(),
    logQuery: async (e) => { logs.push(e); },
    audit: async (e) => { audits.push(e); },
    getUser: (r: any) => r.authUser,
    promptVars: (uc): Record<string, string> => (uc === "NL_TO_SQL" ? { allowed_functions: "count" } : {}),
    ...over,
  };
  return { stub, deps, logs, audits, gate: g };
}

/** the caller is taken from the x-test-user header (JSON principal), so one app serves several users */
async function appFor(deps: NlQueryRouteDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  app.addHook("onRequest", async (req) => {
    const h = req.headers["x-test-user"];
    if (typeof h === "string") (req as any).authUser = JSON.parse(h);
  });
  await createNlQueryRoutes(deps)(app);
  await app.ready();
  return app;
}
const as = (p: NlPrincipal) => ({ "x-test-user": JSON.stringify(p) });
const until = async (cond: () => boolean) => { for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5)); };

beforeEach(() => clearProviderEnv());
afterEach(() => vi.unstubAllEnvs());

describe("AM-NFR1-ROWSFIRST — flag off (default) is today's behaviour", () => {
  it("runNlQuery never calls onRowsReady and the trace has no ROWS_READY step", async () => {
    const h = harness([sqlReply("SELECT name_en FROM cctns.t_person"), ratReply("Three.")]);
    h.gate.release();
    const seen: NlProvisionalResponse[] = [];
    const out = await runNlQuery(h.deps, { requestId: "r", principal: ME, question: "how many persons", onRowsReady: (p) => seen.push(p) });
    expect(out.kind).toBe("answered");
    if (out.kind !== "answered") return;
    expect(seen).toHaveLength(0);
    expect(out.body.trace.map((t) => t.step)).toEqual(["DICTIONARY", "MASK", "ROUTE", "NL_TO_SQL", "VALIDATE", "EXECUTE", "RATIONALE"]);
    expect(out.body).not.toHaveProperty("rowsReadyMs");
    expect(h.logs[0]).not.toHaveProperty("rowsReadyMs");
  });

  it("POST answers 200 with answer + rows + rationale; the result route is not registered", async () => {
    const h = harness([sqlReply("SELECT name_en FROM cctns.t_person"), ratReply("Three.")]);
    h.gate.release();
    const app = await appFor(h.deps);
    const r = await app.inject({ method: "POST", url: "/api/v1/query", headers: as(ME), payload: { question: "how many persons" } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ outcome: OUTCOME_ANSWERED, answer: "Three.", rationale: "Counted rows.", rows: ROWS });
    const g = await app.inject({ method: "GET", url: `/api/v1/query/${r.json().queryId}/result`, headers: as(ME) });
    expect(g.statusCode).toBe(404);
    expect(g.json().error).not.toBe(CODE_NOT_FOUND); // Fastify's own route-not-found, not ours
    await app.close();
  });
});

describe("AM-NFR1-ROWSFIRST — runNlQuery with the flag on", () => {
  it("rows are handed over after EXECUTE and before ANSWER_RATIONALE; provisional is not an answer; final records both latencies", async () => {
    const h = harness([sqlReply("SELECT name_en FROM cctns.t_person"), ratReply("Three.")], { rowsFirst: true });
    let provisional: NlProvisionalResponse | null = null;
    let rationaleStartedAtRows = true;
    const run = runNlQuery(h.deps, {
      requestId: "r", principal: ME, question: "how many persons",
      onRowsReady: (p) => { provisional = p; rationaleStartedAtRows = h.gate.started(); },
    });
    await until(() => provisional !== null);
    const p = provisional as unknown as NlProvisionalResponse;
    expect(rationaleStartedAtRows).toBe(false);
    expect(p).toMatchObject({ outcome: OUTCOME_EXPLAINING, answer: null, rationale: null, route: "SQL", sql: "SELECT name_en FROM cctns.t_person", rows: ROWS, rowCount: 1, citations: [] });
    expect(p.resultPath).toBe(`/api/v1/query/${p.queryId}/result`);
    expect(p.trace.map((t) => t.step)).toEqual(["DICTIONARY", "MASK", "ROUTE", "NL_TO_SQL", "VALIDATE", "EXECUTE", "ROWS_READY"]);
    expect(p.promptVersion).toBe("NL_TO_SQL@1");
    h.gate.release();
    const out = await run;
    if (out.kind !== "answered") throw new Error(out.kind);
    // AC-004-1: the rationale still runs after EXECUTE from the executed SQL + masked rows
    expect(h.stub.fetchCalls[1].raw).toContain("SQL:\\nSELECT name_en FROM cctns.t_person");
    expect(h.stub.fetchCalls[1].raw).not.toContain("Synthetic Person");
    expect(out.body.trace.map((t) => t.step)).toEqual(["DICTIONARY", "MASK", "ROUTE", "NL_TO_SQL", "VALIDATE", "EXECUTE", "ROWS_READY", "RATIONALE"]);
    expect(out.body.rowsReadyMs).toBe(p.rowsReadyMs);
    expect(out.body.latencyMs).toBeGreaterThanOrEqual(p.rowsReadyMs);
    expect(h.logs[0]).toMatchObject({ outcome: OUTCOME_ANSWERED, rowsReadyMs: p.rowsReadyMs, answer: "Three." });
    expect(h.logs[0].trace.find((t) => t.step === "ROWS_READY")?.detail).toEqual({ rowsReadyMs: p.rowsReadyMs });
  });

  it("a question that never reaches EXECUTE (rejected) gets no provisional body", async () => {
    const h = harness([sqlReply("DELETE FROM x")], {
      rowsFirst: true, validateSql: () => ({ ok: false, reason: "NOT_SELECT", detail: "", repairable: false }),
    });
    const seen: NlProvisionalResponse[] = [];
    const out = await runNlQuery(h.deps, { requestId: "r", principal: ME, question: "delete things", onRowsReady: (p) => seen.push(p) });
    expect(out.kind).toBe("rejected");
    expect(seen).toHaveLength(0);
  });
});

describe("AM-NFR1-ROWSFIRST — HTTP with the flag on", () => {
  it("provisional → final: POST 202 EXPLAINING, result 202 while explaining, then 200 ANSWERED", async () => {
    const h = harness([sqlReply("SELECT name_en FROM cctns.t_person"), ratReply("Three persons.")], { rowsFirst: true });
    const app = await appFor(h.deps);
    const r = await app.inject({ method: "POST", url: "/api/v1/query", headers: as(ME), payload: { question: "how many persons" } });
    expect(r.statusCode).toBe(202);
    const p = r.json();
    expect(p).toMatchObject({ outcome: OUTCOME_EXPLAINING, answer: null, rationale: null, rows: ROWS, route: "SQL" });
    expect(h.audits.at(-1)).toMatchObject({ outcome: "ALLOWED", statusCode: 202, detail: { outcome: OUTCOME_EXPLAINING, queryId: p.queryId } });
    const pending = await app.inject({ method: "GET", url: `${p.resultPath}?waitMs=0`, headers: as(ME) });
    expect(pending.statusCode).toBe(202);
    expect(pending.json()).toMatchObject({ outcome: OUTCOME_EXPLAINING, answer: null, queryId: p.queryId });
    // the long-poll returns as soon as the explanation is there
    const final = app.inject({ method: "GET", url: p.resultPath, headers: as(ME) });
    await until(() => h.gate.started());
    h.gate.release();
    const f = await final;
    expect(f.statusCode).toBe(200);
    expect(f.json()).toMatchObject({ outcome: OUTCOME_ANSWERED, answer: "Three persons.", rationale: "Counted rows.", rows: ROWS, queryId: p.queryId, rowsReadyMs: p.rowsReadyMs });
    // collectable again (idempotent) until it expires
    expect((await app.inject({ method: "GET", url: `${p.resultPath}?waitMs=0`, headers: as(ME) })).statusCode).toBe(200);
    expect(h.audits).toHaveLength(1); // one query.run audit per POST; the result route does not audit
    await app.close();
  });

  it("AT-FR004-20 (amended): rationale fails after the rows were sent → final 503 LLM_UNAVAILABLE, never an answer", async () => {
    const h = harness([sqlReply("SELECT name_en FROM cctns.t_person"), { status: 500, body: {} }], { rowsFirst: true });
    const app = await appFor(h.deps);
    const r = await app.inject({ method: "POST", url: "/api/v1/query", headers: as(ME), payload: { question: "how many persons" } });
    expect(r.statusCode).toBe(202);
    h.gate.release();
    const f = await app.inject({ method: "GET", url: r.json().resultPath, headers: as(ME) });
    expect(f.statusCode).toBe(503);
    expect(f.json()).toMatchObject({ error: CODE_LLM_UNAVAILABLE, details: { queryId: r.json().queryId } });
    expect(f.json()).not.toHaveProperty("rows");
    expect(f.json()).not.toHaveProperty("answer");
    expect(f.headers["retry-after"]).toBe("5");
    expect(h.logs[0]).toMatchObject({ outcome: CODE_LLM_UNAVAILABLE, answer: null, rationale: null, rejectReason: "ANSWER_RATIONALE UPSTREAM_STATUS" });
    expect(typeof h.logs[0].rowsReadyMs).toBe("number");
    await app.close();
  });

  it("failures before EXECUTE answer the POST directly (no 202): NL_TO_SQL down → 503", async () => {
    const h = harness([{ status: 500, body: {} }], { rowsFirst: true });
    const app = await appFor(h.deps);
    const r = await app.inject({ method: "POST", url: "/api/v1/query", headers: as(ME), payload: { question: "how many persons" } });
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe(CODE_LLM_UNAVAILABLE);
    await app.close();
  });

  it("authz on the result: unauthenticated 401, denied role 403, another user / another scope / unknown id 404", async () => {
    const h = harness([sqlReply("SELECT name_en FROM cctns.t_person"), ratReply("Three.")], {
      rowsFirst: true,
      authorize: (p) => { if (!p.roles.includes("sho")) throw Object.assign(new Error("Your role cannot use the query console"), { statusCode: 403, code: "FORBIDDEN" }); },
    });
    const app = await appFor(h.deps);
    const r = await app.inject({ method: "POST", url: "/api/v1/query", headers: as(ME), payload: { question: "how many persons" } });
    expect(r.statusCode).toBe(202);
    const url = `${r.json().resultPath}?waitMs=0`;
    const noSession = await app.inject({ method: "GET", url });
    expect([noSession.statusCode, noSession.json().error]).toEqual([401, CODE_AUTH]);
    const admin = await app.inject({ method: "GET", url, headers: as({ userId: ME.userId, scopePaths: ME.scopePaths, roles: ["platform_administrator"] }) });
    expect(admin.statusCode).toBe(403);
    const other = await app.inject({ method: "GET", url, headers: as(OTHER) });
    expect([other.statusCode, other.json().error]).toEqual([404, CODE_NOT_FOUND]);
    const moved = await app.inject({ method: "GET", url, headers: as({ ...ME, scopePaths: ["ap.r1.gnt.ps9"] }) });
    expect([moved.statusCode, moved.json().error]).toEqual([404, CODE_NOT_FOUND]);
    const unknown = await app.inject({ method: "GET", url: "/api/v1/query/00000000-0000-4000-8000-000000000000/result?waitMs=0", headers: as(ME) });
    expect([unknown.statusCode, unknown.json().error]).toEqual([404, CODE_NOT_FOUND]);
    const bad = await app.inject({ method: "GET", url: `${r.json().resultPath}?waitMs=abc`, headers: as(ME) });
    expect(bad.statusCode).toBe(400);
    h.gate.release();
    const mine = await app.inject({ method: "GET", url: r.json().resultPath, headers: as(ME) });
    expect(mine.statusCode).toBe(200);
    await app.close();
  });
});

describe("RowsFirstRegistry", () => {
  const prov = (queryId: string) => ({ queryId } as unknown as NlProvisionalResponse);
  it("expires entries after the TTL and keeps finished outcomes until then", async () => {
    let t = 1_000;
    const reg = new RowsFirstRegistry(100, () => t);
    const done: NlQueryOutcome = { kind: "llm_unavailable", status: 503, queryId: "q1" };
    const e = reg.put(prov("q1"), ME, Promise.resolve(done));
    expect(await reg.wait(e, 50)).toEqual(done);
    expect(reg.get("q1", ME)?.final).toEqual(done);
    t += 100;
    expect(reg.get("q1", ME)).toBeNull();
  });
  it("wait returns null when the outcome is not there in time", async () => {
    const reg = new RowsFirstRegistry();
    const e = reg.put(prov("q2"), ME, new Promise(() => undefined));
    expect(await reg.wait(e, 10)).toBeNull();
  });
});
