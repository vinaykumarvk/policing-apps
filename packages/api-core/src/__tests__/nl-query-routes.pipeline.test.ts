/**
 * Opt-in pipeline mode of createNlQueryRoutes / runNlQuery (LLD FR-004 §7, §9.3, §10.1; gap C-01..C-03).
 * api-core side only: validator, scoped executor, dictionary and query log are injected stubs here (the real ones
 * are kavach-api's, phase P13). Stub gateway (fetch spy) — no live LLM API call, synthetic canary values.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { FastifyInstance } from "fastify";
import {
  createNlQueryRoutes, runNlQuery, detectLanguage, NlQueryRejectedError,
  type NlQueryRouteDeps, type NlQueryLogEntry, type NlDictionary, type NlSqlValidation, type NlPrincipal, type NlAuditEntry,
} from "../routes/nl-query-routes";
import { sendApiError } from "../errors";
import { createApp } from "../app-builder";
import { makeStub, openAiReply, clearProviderEnv, type Scripted, type Stub } from "./llm-test-stubs";

const PROMPTS = {
  NL_TO_SQL: { text: "SQL please. Functions: {{allowed_functions}}", version: 1 },
  ANSWER_RATIONALE: { text: "Explain in {{language_name}} ({{language_code}}).", version: 3 },
};
const PRINCIPAL: NlPrincipal = { userId: "sho.ps1", scopePaths: ["ap.r1.gnt.ps1"], roles: ["sho"] };
const CANARY_PHONE = "9000012345";
const CANARY_NAME = "Canary Venkatesh";

const sqlReply = (sql: string) => openAiReply(JSON.stringify({ sql, tables: ["cctns.t_person"], assumptions: [] }));
const ratReply = (answer: string, rationale = "Counted rows from cctns.t_person.") => openAiReply(JSON.stringify({ answer, rationale, language: "en" }));

const dict = (over: Partial<NlDictionary> = {}): NlDictionary => ({
  state: "ready", problems: [], allowTerms: ["guntur"], sha256: "abc", schemas: ["cctns"], tables: 3,
  render: ({ language }) => `DATA DICTIONARY (${language}): cctns.t_person(name_en PERSON, mobile_no)`,
  columnHints: () => ({ name_en: "PERSON_NAME", mobile_no: "PHONE" }),
  ...over,
});

const okValidator = (sql: string): NlSqlValidation => ({ ok: true, normalizedSql: sql.replace(/;\s*$/, "").trim(), tables: ["cctns.t_person"] });

interface Harness { stub: Stub; deps: NlQueryRouteDeps; logs: NlQueryLogEntry[]; executed: string[]; audits: NlAuditEntry[] }

function harness(replies: Scripted[], over: Partial<NlQueryRouteDeps> = {}, rows: Record<string, unknown>[] = [{ name_en: CANARY_NAME, mobile_no: CANARY_PHONE, n: 1 }]): Harness {
  const stub = makeStub({ prompts: PROMPTS, replies, maxRetries: 0 });
  const logs: NlQueryLogEntry[] = [];
  const executed: string[] = [];
  const audits: NlAuditEntry[] = [];
  const deps: NlQueryRouteDeps = {
    queryFn: async () => ({ rows: [], rowCount: 0 }),
    llmProvider: stub.llm,
    dbSchemaContext: "unused in pipeline mode when a dictionary is given",
    appId: "kavach",
    typedErrors: true, postExecutionRationale: true, requestSchema: "kavach", historyRoutes: "none", repairOnce: true, rowCap: 200,
    useCases: { generate: "NL_TO_SQL", rationale: "ANSWER_RATIONALE" },
    validateSql: okValidator,
    executeScoped: async (sql) => { executed.push(sql); return { rows, rowCount: rows.length, truncated: false }; },
    dictionary: async () => dict(),
    logQuery: async (e) => { logs.push(e); },
    audit: async (e) => { audits.push(e); },
    promptVars: (uc): Record<string, string> => (uc === "NL_TO_SQL" ? { allowed_functions: "count" } : {}),
    getUser: (r: any) => r.authUser,
    ...over,
  };
  return { stub, deps, logs, executed, audits };
}

async function appFor(deps: NlQueryRouteDeps, user: Record<string, unknown> | null = { userId: "sho.ps1", scopePaths: ["ap.r1.gnt.ps1"], roles: ["sho"] }): Promise<FastifyInstance> {
  // same AJV policy the kavach app passes through createApp({ fastifyOptions }) (LLD FR-004 §4.4, VAL-POLICY)
  const app = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  app.addHook("onRequest", async (req) => { if (user) (req as any).authUser = user; });
  await createNlQueryRoutes(deps)(app);
  await app.ready();
  return app;
}

beforeEach(() => clearProviderEnv());
afterEach(() => vi.unstubAllEnvs());

describe("runNlQuery — SQL route", () => {
  it("answered: NL_TO_SQL → validate → execute → ANSWER_RATIONALE after execution; masked payloads; one log entry", async () => {
    const h = harness([sqlReply("SELECT name_en, mobile_no FROM cctns.t_person WHERE mobile_no = '[PHONE_1]';"), ratReply("[PERSON_1] has phone [PHONE_1].")]);
    const out = await runNlQuery(h.deps, { requestId: "r1", principal: PRINCIPAL, question: `Who is accused ${CANARY_NAME} with phone ${CANARY_PHONE}?` });
    expect(out.kind).toBe("answered");
    if (out.kind !== "answered") return;

    // D-4.11: placeholder substituted before validation/execution, real value executed
    expect(h.executed).toEqual([`SELECT name_en, mobile_no FROM cctns.t_person WHERE mobile_no = '${CANARY_PHONE}'`]);
    // every gateway payload is masked
    expect(h.stub.fetchCalls).toHaveLength(2);
    for (const c of h.stub.fetchCalls) {
      expect(c.raw).not.toContain(CANARY_PHONE);
      expect(c.raw).not.toContain(CANARY_NAME);
    }
    // rationale call happens after execution and sees the masked SQL + rows
    expect(h.stub.fetchCalls[1].raw).toContain("TOTAL ROWS: 1");
    expect(h.stub.fetchCalls[1].raw).toContain("mobile_no = '[PHONE_1]'");
    expect(h.stub.fetchCalls[1].raw).toContain("Explain in English (en).");

    // HTTP answer unmasked for the caller (values from own question / RLS rows); raw rows returned
    expect(out.body.answer).toBe(`${CANARY_NAME} has phone ${CANARY_PHONE}.`);
    expect(out.body.rows).toEqual([{ name_en: CANARY_NAME, mobile_no: CANARY_PHONE, n: 1 }]);
    expect(out.body).toMatchObject({ route: "SQL", routeReason: "FIXED: SQL only", outcome: "ANSWERED", rowCount: 1, truncated: false, language: "en", dataLabel: "synthetic", notices: [], citations: [] });
    expect(out.body.sql).toBe(`SELECT name_en, mobile_no FROM cctns.t_person WHERE mobile_no = '${CANARY_PHONE}'`);
    expect(out.body.promptVersion).toBe("NL_TO_SQL@1,ANSWER_RATIONALE@3");
    expect(out.body.model).toBe("openai:stub-model");
    expect(out.body.trace.map((t) => t.step)).toEqual(["DICTIONARY", "MASK", "ROUTE", "NL_TO_SQL", "VALIDATE", "EXECUTE", "ANSWER_RATIONALE"]);
    expect(JSON.stringify(out.body.trace)).not.toContain(CANARY_PHONE);

    // query log: stored answer and rows masked (D-4.12)
    expect(h.logs).toHaveLength(1);
    const log = h.logs[0];
    expect(log).toMatchObject({ outcome: "ANSWERED", rejectReason: null, rowCount: 1, promptVersion: "NL_TO_SQL@1,ANSWER_RATIONALE@3", model: "openai:stub-model", userId: "sho.ps1", language: "en", route: "SQL" });
    expect(log.answer).toBe("[PERSON_1] has phone [PHONE_1].");
    expect(JSON.stringify(log.rowsSample)).not.toContain(CANARY_PHONE);
    expect(JSON.stringify(log.rowsSample)).not.toContain(CANARY_NAME);
    expect(log.question).toContain(CANARY_PHONE); // the caller's own question, stored as asked (LLD §9.4)
  });

  it("unmaskForCaller keeps values outside the caller's node masked", async () => {
    const h = harness([sqlReply("SELECT 1"), ratReply("[PERSON_9] unknown, [PERSON_1] known")]);
    const out = await runNlQuery(h.deps, { requestId: "r1", principal: PRINCIPAL, question: "list accused Ravi Kumar" });
    if (out.kind !== "answered") throw new Error(out.kind);
    expect(out.body.answer).toBe("[PERSON_9] unknown, Ravi Kumar known");
  });

  it("TC-004-40 repair round: unqualified table rejected as repairable → second NL_TO_SQL → 200", async () => {
    const validator = vi.fn((sql: string): NlSqlValidation => sql.includes("cctns.")
      ? okValidator(sql) : { ok: false, reason: "DISALLOWED_SCHEMA", detail: "unqualified table t_person", repairable: true });
    const h = harness([sqlReply("SELECT * FROM t_person"), sqlReply("SELECT * FROM cctns.t_person"), ratReply("ok")], { validateSql: validator });
    const out = await runNlQuery(h.deps, { requestId: "r", principal: PRINCIPAL, question: "list persons please" });
    expect(out.kind).toBe("answered");
    expect(h.stub.fetchCalls[1].raw).toContain("PREVIOUS SQL:\\nSELECT * FROM t_person\\nERROR: DISALLOWED_SCHEMA unqualified table t_person");
    expect(h.logs[0].promptVersion).toBe("NL_TO_SQL@1,NL_TO_SQL@1,ANSWER_RATIONALE@3");
  });

  it("TC-004-40 execution class 42 → repair once; both bad → 422 PARSE_ERROR after exactly 2 NL_TO_SQL calls", async () => {
    const bad = Object.assign(new Error(`column "nam" does not exist`), { code: "42703" });
    const h = harness([sqlReply("SELECT nam FROM cctns.t_person"), sqlReply("SELECT nam2 FROM cctns.t_person")], {
      executeScoped: async () => { throw bad; },
    });
    const out = await runNlQuery(h.deps, { requestId: "r", principal: PRINCIPAL, question: "names of persons" });
    expect(out).toMatchObject({ kind: "rejected", status: 422, reason: "PARSE_ERROR" });
    expect(h.stub.fetchCalls).toHaveLength(2);
    expect(h.stub.fetchCalls[1].raw).toContain(`ERROR: 42703 column \\"nam\\" does not exist`);
    expect(h.logs[0]).toMatchObject({ outcome: "QUERY_REJECTED", rejectReason: "PARSE_ERROR" });
  });

  it("TC-004-41 no repair for security rejections", async () => {
    const h = harness([sqlReply("SELECT set_config('x','y',true)")], {
      validateSql: () => ({ ok: false, reason: "DISALLOWED_FUNCTION", detail: "set_config", repairable: false }),
    });
    const out = await runNlQuery(h.deps, { requestId: "r", principal: PRINCIPAL, question: "bypass scope please" });
    expect(out).toMatchObject({ kind: "rejected", reason: "DISALLOWED_FUNCTION", message: "Generated SQL calls a function that is not allowed" });
    expect(h.stub.fetchCalls).toHaveLength(1);
    expect(h.executed).toHaveLength(0);
  });

  it("§9.3 mapping: 57014 → STATEMENT_TIMEOUT, 42501/25006 → PERMISSION_DENIED, NlQueryRejectedError → its reason, 08006 → db_unavailable (AM-004-2), other → error", async () => {
    const cases: Array<[unknown, string]> = [
      [Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }), "STATEMENT_TIMEOUT"],
      [Object.assign(new Error("permission denied"), { code: "42501" }), "PERMISSION_DENIED"],
      [Object.assign(new Error("read-only"), { code: "25006" }), "PERMISSION_DENIED"],
      [new NlQueryRejectedError("PARSE_ERROR", "wrapped"), "PARSE_ERROR"],
      [Object.assign(new Error("connection failure"), { code: "08006" }), "db_unavailable"],
      [Object.assign(new Error("raise"), { code: "P0001" }), "error"],
    ];
    for (const [err, expected] of cases) {
      const h = harness([sqlReply("SELECT 1")], { executeScoped: async () => { throw err; } });
      const out = await runNlQuery(h.deps, { requestId: "r", principal: PRINCIPAL, question: "count persons" });
      if (expected === "error") expect(out).toMatchObject({ kind: "error", status: 500 });
      else if (expected === "db_unavailable") expect(out).toMatchObject({ kind: "db_unavailable", status: 503 });
      else expect(out).toMatchObject({ kind: "rejected", reason: expected });
      expect(h.stub.fetchCalls).toHaveLength(1);
    }
  });

  it("TC-004-42 LLM unavailable before SQL → llm_unavailable, sql_text null", async () => {
    const h = harness([{ status: 500, body: {} }]);
    const out = await runNlQuery(h.deps, { requestId: "r", principal: PRINCIPAL, question: "count persons" });
    expect(out).toMatchObject({ kind: "llm_unavailable", status: 503 });
    expect(h.logs[0]).toMatchObject({ outcome: "LLM_UNAVAILABLE", sqlText: null, rejectReason: "NL_TO_SQL UPSTREAM_STATUS", promptVersion: "NL_TO_SQL@1", model: "openai:stub-model", answer: null });
    expect(h.executed).toHaveLength(0);
  });

  it("TC-004-43 LLM unavailable after execution → no rows/answer; log keeps sql_text and row_count", async () => {
    const h = harness([sqlReply("SELECT name_en FROM cctns.t_person"), { status: 500, body: {} }]);
    const out = await runNlQuery(h.deps, { requestId: "r", principal: PRINCIPAL, question: "count persons" });
    expect(out).toEqual({ kind: "llm_unavailable", status: 503, queryId: expect.any(String) });
    expect(h.logs[0]).toMatchObject({ outcome: "LLM_UNAVAILABLE", sqlText: "SELECT name_en FROM cctns.t_person", rowCount: 1, answer: null, rejectReason: "ANSWER_RATIONALE UPSTREAM_STATUS" });
    expect(h.logs[0].promptVersion).toBe("NL_TO_SQL@1,ANSWER_RATIONALE@3");
  });

  it("D-4.9 dictionary failed → error, no LLM call, prompt_version/model 'none'", async () => {
    const h = harness([], { dictionary: async () => dict({ state: "failed", problems: ["no RLS-enabled table"] }) });
    const out = await runNlQuery(h.deps, { requestId: "r", principal: PRINCIPAL, question: "count persons" });
    expect(out).toMatchObject({ kind: "error", status: 500 });
    expect(h.stub.fetchCalls).toHaveLength(0);
    expect(h.logs[0]).toMatchObject({ outcome: "ERROR", rejectReason: "dictionary: no RLS-enabled table", promptVersion: "none", model: "none" });
  });

  it("empty generated SQL is a repairable PARSE_ERROR", async () => {
    const h = harness([sqlReply("  "), sqlReply("SELECT 1"), ratReply("one")]);
    const out = await runNlQuery(h.deps, { requestId: "r", principal: PRINCIPAL, question: "count persons" });
    expect(out.kind).toBe("answered");
    expect(h.stub.fetchCalls).toHaveLength(3);
  });

  it("known-name lookup values are masked; lookup failure is skipped", async () => {
    const h = harness([sqlReply("SELECT 1"), ratReply("x")], { masking: { lookupKnownNames: async () => ["రమేష్"] } });
    await runNlQuery(h.deps, { requestId: "r", principal: PRINCIPAL, question: "రమేష్ కేసులు ఎన్ని" });
    expect(h.stub.fetchCalls[0].raw).not.toContain("రమేష్");
    expect(h.stub.fetchCalls[0].raw).toContain("QUESTION (te)");
    const h2 = harness([sqlReply("SELECT 1"), ratReply("x")], { masking: { lookupKnownNames: async () => { throw new Error("db down"); } } });
    expect((await runNlQuery(h2.deps, { requestId: "r", principal: PRINCIPAL, question: "count persons" })).kind).toBe("answered");
  });

  it("rows capped at rowCap; LLM sees only the prefix that fits the budget", async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ id: i, note: "x".repeat(200) }));
    const h = harness([sqlReply("SELECT 1"), ratReply("many")], {
      executeScoped: async () => ({ rows: many, rowCount: 250, truncated: true }),
    }, many);
    const out = await runNlQuery(h.deps, { requestId: "r", principal: PRINCIPAL, question: "list notes" });
    if (out.kind !== "answered") throw new Error(out.kind);
    expect(out.body.rows).toHaveLength(200);
    expect(out.body).toMatchObject({ rowCount: 250, truncated: true });
    expect(h.stub.fetchCalls[1].raw).toMatch(/TOTAL ROWS: 250 \(first \d+ shown\)/);
  });

  it("detectLanguage", () => {
    expect(detectLanguage("How many FIRs in Guntur?")).toBe("en");
    expect(detectLanguage("గుంటూరులో ఎన్ని కేసులు")).toBe("te");
  });
});

describe("POST /api/v1/query in pipeline mode (§10.1)", () => {
  it("200 QueryResponse; audit ALLOWED with no question text", async () => {
    const h = harness([sqlReply("SELECT 1"), ratReply("one row")]);
    const app = await appFor(h.deps);
    const res = await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: `phone ${CANARY_PHONE} owner?`, language: "en", route: "AUTO" } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toMatchObject({ outcome: "ANSWERED", answer: "one row", route: "SQL" });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({ action: "query.run", outcome: "ALLOWED", statusCode: 200 });
    expect(JSON.stringify(h.audits[0])).not.toContain(CANARY_PHONE);
    // history route not registered by the pipeline (historyRoutes: "none")
    expect((await app.inject({ method: "GET", url: "/api/v1/query/history" })).statusCode).toBe(404);
    await app.close();
  });

  it("422 QUERY_REJECTED with reason, no sql/rows/answer", async () => {
    const h = harness([sqlReply("DELETE FROM cctns.t_person")], { validateSql: () => ({ ok: false, reason: "NOT_SELECT", detail: "DeleteStmt", repairable: false }) });
    const app = await appFor(h.deps);
    const res = await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "delete all persons" } });
    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.payload);
    expect(body).toEqual({ error: "QUERY_REJECTED", message: "Only read-only queries are allowed", statusCode: 422, reason: "NOT_SELECT", requestId: expect.any(String), details: { queryId: expect.any(String) } });
    await app.close();
  });

  it("503 LLM_UNAVAILABLE with Retry-After: 5 and no regex fallback", async () => {
    const h = harness([{ status: 500, body: {} }], { queryPatterns: [{ pattern: /.*/, sqlTemplate: "SELECT 1", description: "any" }] });
    const app = await appFor(h.deps);
    const res = await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "count persons" } });
    expect(res.statusCode).toBe(503);
    expect(res.headers["retry-after"]).toBe("5");
    const body = JSON.parse(res.payload);
    expect(body.error).toBe("LLM_UNAVAILABLE");
    expect(body).not.toHaveProperty("rows");
    expect(body).not.toHaveProperty("answer");
    expect(body).not.toHaveProperty("sql");
    await app.close();
  });

  it("401 AUTHENTICATION_REQUIRED; 403 from authorize; no log rows; audits DENIED", async () => {
    const h = harness([], {
      authorize: (p) => {
        if (p.scopePaths.length === 0) throw Object.assign(new Error("No active posting"), { statusCode: 403, code: "SCOPE_NOT_RESOLVED" });
        if (!p.roles.includes("sho")) throw Object.assign(new Error("Forbidden"), { statusCode: 403, code: "FORBIDDEN" });
      },
    });
    const anon = await appFor(h.deps, null);
    const r1 = await anon.inject({ method: "POST", url: "/api/v1/query", payload: { question: "count persons" } });
    expect(r1.statusCode).toBe(401);
    expect(JSON.parse(r1.payload).error).toBe("AUTHENTICATION_REQUIRED");
    await anon.close();
    const admin = await appFor(h.deps, { userId: "admin", scopePaths: ["ap"], roles: ["platform_administrator"] });
    const r2 = await admin.inject({ method: "POST", url: "/api/v1/query", payload: { question: "count persons" } });
    expect([r2.statusCode, JSON.parse(r2.payload).error]).toEqual([403, "FORBIDDEN"]);
    await admin.close();
    const noPost = await appFor(h.deps, { userId: "sp", scopePaths: [], roles: ["sho"] });
    const r3 = await noPost.inject({ method: "POST", url: "/api/v1/query", payload: { question: "count persons" } });
    expect([r3.statusCode, JSON.parse(r3.payload).error]).toEqual([403, "SCOPE_NOT_RESOLVED"]);
    await noPost.close();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.logs).toHaveLength(0);
    expect(h.stub.fetchCalls).toHaveLength(0);
    expect(h.audits.map((a) => a.outcome)).toEqual(["DENIED", "DENIED", "DENIED"]);
  });

  it("question length checked after trim; unknown property and bad enum rejected; 0 gateway calls", async () => {
    const h = harness([]);
    const app = await appFor(h.deps);
    for (const payload of [{ question: "  ab  " }, { question: "ab" }, { question: "x".repeat(1001) }, { question: "count persons", foo: 1 }, { question: "count persons", language: "hi" }]) {
      const res = await app.inject({ method: "POST", url: "/api/v1/query", payload });
      expect(res.statusCode).toBe(400);
    }
    expect(h.stub.fetchCalls).toHaveLength(0);
    await app.close();
  });

  it("pipeline mode without the required hooks is a configuration error", () => {
    const h = harness([]);
    expect(() => createNlQueryRoutes({ ...h.deps, executeScoped: undefined })).toThrow(/requires executeScoped and validateSql/);
  });
});

describe("api-core additions: sendApiError, createApp readiness", () => {
  it("sendApiError sets Retry-After and the optional fields", async () => {
    const app = Fastify({ logger: false });
    app.get("/x", async (_req, reply) => sendApiError(reply, 503, "LLM_UNAVAILABLE", "down", { retryAfterS: 5, details: { queryId: "q" }, requestId: "r" }));
    app.get("/y", async (_req, reply) => sendApiError(reply, 400, "VALIDATION_ERROR", "bad"));
    const r = await app.inject({ method: "GET", url: "/x" });
    expect(r.headers["retry-after"]).toBe("5");
    expect(JSON.parse(r.payload)).toEqual({ error: "LLM_UNAVAILABLE", message: "down", statusCode: 503, requestId: "r", details: { queryId: "q" } });
    expect(JSON.parse((await app.inject({ method: "GET", url: "/y" })).payload)).toEqual({ error: "VALIDATION_ERROR", message: "bad", statusCode: 400 });
    await app.close();
  });

  const base = {
    apiTitle: "t", apiDescription: "t",
    authMiddleware: { register: () => {} } as any,
    auditLogger: { register: () => {} } as any,
    dbQueryFn: async () => ({ rows: [] }),
    logWarnFn: () => {},
    domainRoutes: async () => {},
  };

  it("/ready uses the readiness option when given", async () => {
    const app = await createApp({ ...base, readiness: async () => ({ httpStatus: 503, body: { status: "down", checks: { dictionary: "down" } } }) }, false);
    const r = await app.inject({ method: "GET", url: "/ready" });
    expect(r.statusCode).toBe(503);
    expect(JSON.parse(r.payload)).toEqual({ status: "down", checks: { dictionary: "down" } });
    await app.close();
  });

  it("/ready keeps the DB-only behaviour without the option; fastifyOptions passthrough", async () => {
    const app = await createApp({ ...base, fastifyOptions: { ajv: { customOptions: { removeAdditional: false } } } }, false);
    expect(JSON.parse((await app.inject({ method: "GET", url: "/ready" })).payload)).toEqual({ status: "ok" });
    await app.close();
    const down = await createApp({ ...base, dbQueryFn: async () => { throw new Error("x"); } }, false);
    const r = await down.inject({ method: "GET", url: "/ready" });
    expect([r.statusCode, JSON.parse(r.payload)]).toEqual([503, { status: "degraded", reason: "database_unreachable" }]);
    await down.close();
  });
});
