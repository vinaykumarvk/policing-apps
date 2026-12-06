/**
 * AM-NFR1-PAR — parallel hybrid execution in runNlQuery (NFR-1 hybrid p95; LLD FR-004 / FR-005 amendment notes).
 *   speculative start: NL_TO_SQL + RETRIEVE start while HYBRID_ROUTER runs (AUTO route, LLM stage only), consumed or
 *     discarded per route outcome; refusal / failure paths leak nothing into the response, query_log or EXECUTE;
 *   concurrent finish: on BOTH, DOCS_ANSWER runs alongside RATIONALE;
 *   masking: every provider payload (speculative and aborted ones included) is masked;
 *   trace: logical step order kept, ROUTE.detail.speculative { started, discarded } recorded truthfully;
 *   gateway: RouteCallRequest.signal → LlmCallAbortedError, no retry, circuit untouched, prediction row { aborted }.
 * Fake provider = the real gateway (createLlmProvider) over a fetch stub that answers per use case after a
 * controllable delay and honours the AbortSignal. No network, no database, synthetic canary values.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  runNlQuery, type NlQueryRouteDeps, type NlQueryLogEntry, type NlDictionary, type NlSqlValidation, type NlPrincipal,
  type NlHybridHooks, type NlRetrievedChunk, type NlRoute,
} from "../routes/nl-query-routes";
import { createLlmProvider, type LlmProvider, type LlmUseCase, type LlmTextPart } from "../llm/llm-provider";
import { isLlmCallAbortedError, isLlmUnavailableError } from "../llm/errors";
import { createMaskContext } from "../llm/pii-masker";
import { abortError, clearProviderEnv, TEST_KEY } from "./llm-test-stubs";

const PROMPTS: Record<string, { text: string; version: number }> = {
  HYBRID_ROUTER: { text: "ROUTER-PROMPT decide the route.", version: 1 },
  NL_TO_SQL: { text: "SQL-PROMPT Functions: {{allowed_functions}}", version: 1 },
  ANSWER_RATIONALE: { text: "RATIONALE-PROMPT in {{language_name}} ({{language_code}}).", version: 3 },
  DOCS_ANSWER: { text: "DOCS-PROMPT answer in {{language_name}}.", version: 2 },
};
const UC_BY_MARKER: Array<[string, LlmUseCase]> = [
  ["ROUTER-PROMPT", "HYBRID_ROUTER"], ["SQL-PROMPT", "NL_TO_SQL"], ["RATIONALE-PROMPT", "ANSWER_RATIONALE"], ["DOCS-PROMPT", "DOCS_ANSWER"],
];
const PRINCIPAL: NlPrincipal = { userId: "sho.ps1", scopePaths: ["ap.r1.gnt.ps1"], roles: ["sho"] };
const CANARY_PHONE = "9000012345";
const CANARY_NAME = "Canary Venkatesh";
const DOC_PHONE = "9811122233";
const SQL_OK = "SELECT count(*) AS n FROM cctns.t_person";

type Script = { delay: number; content?: string | ((user: string) => string); status?: number };
interface FetchRec { useCase: LlmUseCase; raw: string; user: string; start: number; end: number; aborted: boolean }

let hostSeq = 0;
/** the real gateway over a per-use-case scripted fetch (delay, reply, abort-aware) */
function gateway(script: Partial<Record<LlmUseCase, Script>>, maxRetries = 0) {
  const fetches: FetchRec[] = [];
  const predictions: unknown[][] = [];
  const baseUrl = `https://par-${++hostSeq}.gateway.test/v1`;
  const queryFn = async (text: string, params?: unknown[]) => {
    if (text.includes("FROM llm_provider_config")) {
      return {
        rows: [{
          config_id: "cfg-1", provider: "openai", display_name: "stub", api_base_url: baseUrl, api_key_enc: TEST_KEY,
          model_id: "stub-model", is_active: true, is_default: true, max_tokens: 2048, temperature: 0.3,
          timeout_ms: 30_000, max_retries: maxRetries, config_jsonb: {},
        }],
        rowCount: 1,
      };
    }
    if (text.includes("FROM llm_system_prompt")) {
      const p = PROMPTS[String(params?.[0])];
      return p ? { rows: [{ prompt_text: p.text, version: p.version }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("INSERT INTO model_prediction_log")) predictions.push(params ?? []);
    return { rows: [], rowCount: 0 };
  };
  const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const raw = String(init?.body ?? "");
    const body = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> };
    const system = body.messages[0].content;
    const useCase = UC_BY_MARKER.find(([m]) => system.includes(m))?.[1] ?? ("UNKNOWN" as LlmUseCase);
    const user = body.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
    const rec: FetchRec = { useCase, raw, user, start: Date.now(), end: 0, aborted: false };
    fetches.push(rec);
    const s = script[useCase] ?? { delay: 0, status: 500 };
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, s.delay);
      init?.signal?.addEventListener("abort", () => { clearTimeout(t); rec.aborted = true; rec.end = Date.now(); reject(abortError()); }, { once: true });
    });
    rec.end = Date.now();
    if (s.status) return new Response("{}", { status: s.status, headers: { "Content-Type": "application/json" } });
    const content = typeof s.content === "function" ? s.content(user) : (s.content ?? "{}");
    return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 11, completion_tokens: 7 } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  const llm = createLlmProvider({ queryFn, fetchFn, sleep: async () => {}, env: {} });
  return { llm, fetches, predictions, of: (uc: LlmUseCase) => fetches.filter((f) => f.useCase === uc) };
}

const CHUNKS: NlRetrievedChunk[] = [
  { chunkId: "c1", documentId: "d1", title: "SOP", page: 1, content: `Call the duty officer on ${DOC_PHONE} first.`, score: 0.03 },
  { chunkId: "c2", documentId: "d1", title: "SOP", page: 2, content: "File the report within 24 hours.", score: 0.02 },
];

interface HybridOpts { noDocs?: boolean; retrieveMs?: number; retrieveDown?: boolean }
/** hook bundle shaped like kavach's buildHybridHooks: router + docs answer through the gateway, retrieval faked */
function fakeHybrid(llm: LlmProvider, o: HybridOpts = {}) {
  const retrieved: Array<{ q: string; start: number }> = [];
  const decideCalls: Array<{ requested: string; withCue: boolean }> = [];
  const hooks: NlHybridHooks = {
    async decide(i) {
      decideCalls.push({ requested: i.requested, withCue: !!i.onLlmStage });
      if (i.requested !== "AUTO") return { route: i.requested, reason: "USER_FORCED", rule: "USER_FORCED" };
      if (o.noDocs) return { route: "SQL", reason: "NO_DOCUMENTS", rule: "NO_DOCUMENTS" };
      i.onLlmStage?.();
      const r = await llm.llmRoute<{ route: NlRoute; reason: string }>({
        useCase: "HYBRID_ROUTER", parts: [{ type: "text", source: "user", text: `QUESTION: ${i.maskedQuestion}` }],
        schema: { required: ["route", "reason"], types: { route: "string", reason: "string" }, enums: { route: ["SQL", "DOCS", "BOTH"] } },
        maskContext: i.ctx, temperature: 0, maxTokens: 200, timeoutMs: 4000,
      });
      return { route: r.data.route, reason: `LLM: ${r.data.reason}`, rule: "LLM", call: { promptVersion: r.promptVersion, provider: r.provider, model: r.model } };
    },
    async retrieve(q) {
      retrieved.push({ q, start: Date.now() });
      await new Promise((res) => setTimeout(res, o.retrieveMs ?? 20));
      if (o.retrieveDown) throw Object.assign(new Error("RETRIEVAL_UNAVAILABLE: embedding TIMEOUT"), { code: "RETRIEVAL_UNAVAILABLE" });
      return { chunks: CHUNKS, embeddingModel: "fake-embed", vectorMs: 1, lexicalMs: 1, call: { promptVersion: "EMBEDDING@0", provider: "embedding", model: "fake-embed" } };
    },
    async answerFromDocs(i) {
      const parts: LlmTextPart[] = [
        { type: "text", source: "user", text: `QUESTION: ${i.maskedQuestion}` },
        ...i.chunks.map((c, k) => ({ type: "text" as const, source: "document" as const, text: `EXCERPT [${k + 1}] chunkId=${c.chunkId}\n${c.content}` })),
        ...(i.sqlFacts ? [{ type: "text" as const, source: "data" as const, text: `DATABASE FACTS: SQL ${i.sqlFacts.sql} TOTAL ROWS: ${i.sqlFacts.total} ROWS: ${JSON.stringify(i.sqlFacts.rowsForLlm)}` }] : []),
      ];
      const r = await llm.llmRoute<{ answer: string; citations: Array<{ n: number; chunkId: string }> }>({
        useCase: "DOCS_ANSWER", vars: { language_name: "English" }, parts,
        schema: { required: ["answer", "citations"], types: { answer: "string", citations: "array" } },
        maskContext: i.ctx, temperature: 0.2, maxTokens: 1024, timeoutMs: 10000, entityType: "kavach.query_log", entityId: i.queryId,
        ...(i.signal ? { signal: i.signal } : {}),
      });
      return { answer: r.data.answer, citations: r.data.citations, call: { promptVersion: r.promptVersion, provider: r.provider, model: r.model } };
    },
    finaliseCitations: (answer, cits, provided) => ({
      answer, citations: cits.map((c) => provided[c.n - 1]).filter(Boolean).map((c) => ({ chunkId: c.chunkId })),
    }),
    docsNotFound: () => "No document answers this.",
  };
  return { hooks, retrieved, decideCalls };
}

const dict = (): NlDictionary => ({
  state: "ready", problems: [], allowTerms: [], sha256: "abc", schemas: ["cctns"], tables: 3,
  render: ({ language }) => `DATA DICTIONARY (${language}): cctns.t_person(name_en PERSON, mobile_no)`,
  columnHints: () => ({ name_en: "PERSON_NAME", mobile_no: "PHONE" }),
});

const routeReply = (route: NlRoute) => JSON.stringify({ route, reason: `scripted ${route}` });
const sqlReply = (sql = SQL_OK) => JSON.stringify({ sql, tables: ["cctns.t_person"], assumptions: [] });
const ratReply = JSON.stringify({ answer: "There are [PERSON_1] records.", rationale: "Counted rows.", language: "en" });
const docsReply = JSON.stringify({ answer: "Call the duty officer first [1].", citations: [{ n: 1, chunkId: "c1" }] });

interface H {
  deps: NlQueryRouteDeps; logs: NlQueryLogEntry[]; executed: string[]; validated: string[];
  gw: ReturnType<typeof gateway>; hy: ReturnType<typeof fakeHybrid>;
}
function harness(script: Partial<Record<LlmUseCase, Script>>, o: HybridOpts & { parallel?: boolean; spec?: boolean; validate?: (sql: string) => NlSqlValidation } = {}): H {
  const gw = gateway(script);
  const hy = fakeHybrid(gw.llm, o);
  const logs: NlQueryLogEntry[] = [];
  const executed: string[] = [];
  const validated: string[] = [];
  const deps: NlQueryRouteDeps = {
    queryFn: async () => ({ rows: [], rowCount: 0 }),
    llmProvider: gw.llm, dbSchemaContext: "", appId: "kavach",
    typedErrors: true, postExecutionRationale: true, requestSchema: "kavach", historyRoutes: "none", repairOnce: true, rowCap: 200,
    useCases: { generate: "NL_TO_SQL", rationale: "ANSWER_RATIONALE" },
    validateSql: (sql) => {
      validated.push(sql);
      return o.validate ? o.validate(sql) : { ok: true, normalizedSql: sql.trim(), tables: ["cctns.t_person"] };
    },
    executeScoped: async (sql) => { executed.push(sql); return { rows: [{ name_en: CANARY_NAME, mobile_no: CANARY_PHONE, n: 3 }], rowCount: 1, truncated: false }; },
    dictionary: async () => dict(),
    logQuery: async (e) => { logs.push(e); },
    promptVars: (uc): Record<string, string> => (uc === "NL_TO_SQL" ? { allowed_functions: "count" } : {}),
    hybrid: hy.hooks,
    parallelHybrid: o.parallel ?? true,
    ...(o.spec === false ? { speculativeStart: false } : {}),
  };
  return { deps, logs, executed, validated, gw, hy };
}

const QUESTION = `How many persons like ${CANARY_NAME} with phone ${CANARY_PHONE}, and what does the SOP say?`;
const ask = (h: H, route?: "AUTO" | "SQL" | "DOCS" | "BOTH") => runNlQuery(h.deps, { requestId: "r1", principal: PRINCIPAL, question: QUESTION, ...(route ? { route } : {}) });
const steps = (trace: Array<{ step: string }>) => trace.map((t) => t.step);
const specOf = (trace: Array<{ step: string; detail?: Record<string, unknown> }>) =>
  trace.find((t) => t.step === "ROUTE")?.detail?.speculative as { started: string[]; discarded: Array<{ step: string; state: string; durationMs: number }> } | undefined;
const settle = () => new Promise((res) => setTimeout(res, 120));

beforeEach(() => clearProviderEnv());
afterEach(() => vi.unstubAllEnvs());

describe("AM-NFR1-PAR speculative start", () => {
  it("AUTO → BOTH: NL_TO_SQL and RETRIEVE start while HYBRID_ROUTER runs; both used; trace order kept; nothing discarded", async () => {
    const h = harness({
      HYBRID_ROUTER: { delay: 150, content: routeReply("BOTH") }, NL_TO_SQL: { delay: 150, content: sqlReply() },
      ANSWER_RATIONALE: { delay: 150, content: ratReply }, DOCS_ANSWER: { delay: 150, content: docsReply },
    });
    const t0 = Date.now();
    const out = await ask(h);
    const ms = Date.now() - t0;
    if (out.kind !== "answered") throw new Error(out.kind);
    const [router] = h.gw.of("HYBRID_ROUTER");
    const [gen] = h.gw.of("NL_TO_SQL");
    expect(gen.start).toBeLessThan(router.end);
    expect(h.hy.retrieved[0].start).toBeLessThan(router.end);
    // critical path ≈ max(router, sql) + max(rationale, docs) ≈ 300 ms, not 4 × 150 ms
    expect(ms).toBeLessThan(520);
    expect(steps(out.body.trace)).toEqual(["DICTIONARY", "MASK", "ROUTE", "RETRIEVE", "NL_TO_SQL", "VALIDATE", "EXECUTE", "RATIONALE", "DOCS_ANSWER"]);
    expect(specOf(out.body.trace)).toEqual({ started: ["NL_TO_SQL", "RETRIEVE"], discarded: [] });
    expect(out.body).toMatchObject({ route: "BOTH", outcome: "ANSWERED", answer: "Call the duty officer first [1].", citations: [{ chunkId: "c1" }], rowCount: 1 });
    expect(out.body.promptVersion).toBe("HYBRID_ROUTER@1,EMBEDDING@0,NL_TO_SQL@1,ANSWER_RATIONALE@3,DOCS_ANSWER@2");
    expect(h.executed).toHaveLength(1);
    expect(h.gw.fetches).toHaveLength(4);
  });

  it("AUTO → SQL: the speculative NL_TO_SQL is used (SQL path faster, never slower); the retrieval is discarded and leaves no trace step", async () => {
    const h = harness({
      HYBRID_ROUTER: { delay: 150, content: routeReply("SQL") }, NL_TO_SQL: { delay: 150, content: sqlReply() }, ANSWER_RATIONALE: { delay: 50, content: ratReply },
    }, { retrieveMs: 400 });
    const t0 = Date.now();
    const out = await ask(h);
    const ms = Date.now() - t0;
    if (out.kind !== "answered") throw new Error(out.kind);
    expect(ms).toBeLessThan(380); // router ‖ sql (150) + rationale (50), not 350 + 50; nor waiting for the 400 ms retrieval
    expect(steps(out.body.trace)).toEqual(["DICTIONARY", "MASK", "ROUTE", "NL_TO_SQL", "VALIDATE", "EXECUTE", "RATIONALE"]);
    const spec = specOf(out.body.trace)!;
    expect(spec.started).toEqual(["NL_TO_SQL", "RETRIEVE"]);
    expect(spec.discarded).toEqual([{ step: "RETRIEVE", state: "running", durationMs: expect.any(Number) }]);
    expect(out.body.promptVersion).toBe("HYBRID_ROUTER@1,NL_TO_SQL@1,ANSWER_RATIONALE@3"); // no EMBEDDING: retrieval not used
    expect(out.body.citations).toEqual([]);
    expect(out.body.notices).toEqual([]);
    expect(h.logs[0].trace).toBe(out.body.trace);
  });

  it("AUTO → DOCS: the in-flight NL_TO_SQL is aborted, never validated or executed; aborted call is not a failure", async () => {
    const h = harness({
      HYBRID_ROUTER: { delay: 60, content: routeReply("DOCS") }, NL_TO_SQL: { delay: 400, content: sqlReply("DROP TABLE cctns.t_person") },
      DOCS_ANSWER: { delay: 40, content: docsReply },
    });
    const out = await ask(h);
    if (out.kind !== "answered") throw new Error(out.kind);
    const [gen] = h.gw.of("NL_TO_SQL");
    expect(gen.aborted).toBe(true);
    expect(h.validated).toEqual([]);
    expect(h.executed).toEqual([]);
    expect(out.body).toMatchObject({ route: "DOCS", sql: null, rows: [], rowCount: null, rationale: null });
    expect(steps(out.body.trace)).toEqual(["DICTIONARY", "MASK", "ROUTE", "RETRIEVE", "DOCS_ANSWER"]);
    expect(specOf(out.body.trace)!.discarded).toEqual([{ step: "NL_TO_SQL", state: "aborted", durationMs: expect.any(Number) }]);
    expect(out.body.promptVersion).toBe("HYBRID_ROUTER@1,EMBEDDING@0,DOCS_ANSWER@2");
    expect(h.logs[0]).toMatchObject({ sqlText: null, rowCount: null, rowsSample: null, outcome: "ANSWERED" });
    await settle();
    // gateway record of the aborted speculative call: { aborted: true }, fallback_used false (params[7], params[9])
    const abortedRows = h.gw.predictions.filter((p) => p[4] === "NL_TO_SQL");
    expect(abortedRows).toHaveLength(1);
    expect(JSON.parse(String(abortedRows[0][7]))).toEqual({ aborted: true });
    expect(abortedRows[0][9]).toBe(false);
  });

  it("refusal: HYBRID_ROUTER fails → 503, nothing speculative in the outcome, query_log, trace steps or EXECUTE", async () => {
    const h = harness({ HYBRID_ROUTER: { delay: 50, status: 500 }, NL_TO_SQL: { delay: 300, content: sqlReply() } }, { retrieveMs: 300 });
    const out = await ask(h);
    expect(out).toMatchObject({ kind: "llm_unavailable", status: 503 });
    expect(h.validated).toEqual([]);
    expect(h.executed).toEqual([]);
    expect(h.gw.of("NL_TO_SQL")[0].aborted).toBe(true);
    const log = h.logs[0];
    expect(log).toMatchObject({ outcome: "LLM_UNAVAILABLE", sqlText: null, rowCount: null, rowsSample: null, answer: null, rationale: null, citations: [] });
    expect(log.rejectReason).toMatch(/^HYBRID_ROUTER /);
    expect(log.promptVersion).toBe("HYBRID_ROUTER@1");
    expect(steps(log.trace)).toEqual(["DICTIONARY", "MASK", "ROUTE"]);
    const spec = specOf(log.trace)!;
    expect(spec.started).toEqual(["NL_TO_SQL", "RETRIEVE"]);
    expect(spec.discarded.map((d) => `${d.step}:${d.state}`).sort()).toEqual(["NL_TO_SQL:aborted", "RETRIEVE:running"]);
    expect(JSON.stringify(log)).not.toContain("t_person");
  });

  it("refusal: router fails AFTER the speculative SQL completed → still nothing of it in query_log; state recorded as completed", async () => {
    const h = harness({ HYBRID_ROUTER: { delay: 200, status: 500 }, NL_TO_SQL: { delay: 20, content: sqlReply() } }, { retrieveMs: 5 });
    const out = await ask(h);
    expect(out.kind).toBe("llm_unavailable");
    expect(h.executed).toEqual([]);
    const log = h.logs[0];
    expect(log.sqlText).toBeNull();
    expect(steps(log.trace)).toEqual(["DICTIONARY", "MASK", "ROUTE"]);
    expect(specOf(log.trace)!.discarded.map((d) => `${d.step}:${d.state}`).sort()).toEqual(["NL_TO_SQL:completed", "RETRIEVE:completed"]);
  });

  it("route SQL accepted: an invalid speculative SQL still meets VALIDATE first → 422, never executed", async () => {
    const h = harness({
      HYBRID_ROUTER: { delay: 80, content: routeReply("SQL") }, NL_TO_SQL: { delay: 20, content: sqlReply("DELETE FROM cctns.t_person") },
    }, { validate: () => ({ ok: false, reason: "NOT_SELECT", detail: "DELETE", repairable: false }) });
    const out = await ask(h);
    expect(out).toMatchObject({ kind: "rejected", status: 422, reason: "NOT_SELECT" });
    expect(h.validated).toEqual(["DELETE FROM cctns.t_person"]);
    expect(h.executed).toEqual([]);
    // VALIDATE ran after ROUTE resolved (the result was taken only once the route accepted SQL)
    const trace = h.logs[0].trace;
    expect(steps(trace)).toEqual(["DICTIONARY", "MASK", "ROUTE", "NL_TO_SQL", "VALIDATE"]);
    expect(Date.parse(trace[4].startedAt)).toBeGreaterThanOrEqual(h.gw.of("HYBRID_ROUTER")[0].end - 5);
  });

  it("speculative NL_TO_SQL failure is ignored on DOCS, surfaces as NL_TO_SQL 503 on SQL", async () => {
    const docs = harness({ HYBRID_ROUTER: { delay: 80, content: routeReply("DOCS") }, NL_TO_SQL: { delay: 10, status: 500 }, DOCS_ANSWER: { delay: 10, content: docsReply } });
    const a = await ask(docs);
    expect(a.kind).toBe("answered");
    expect(specOf((a as { body: { trace: [] } }).body.trace)!.discarded).toEqual([{ step: "NL_TO_SQL", state: "failed", durationMs: expect.any(Number) }]);
    const sql = harness({ HYBRID_ROUTER: { delay: 80, content: routeReply("SQL") }, NL_TO_SQL: { delay: 10, status: 500 } });
    const b = await ask(sql);
    expect(b.kind).toBe("llm_unavailable");
    expect(sql.logs[0].rejectReason).toMatch(/^NL_TO_SQL UPSTREAM_STATUS/);
    expect(steps(sql.logs[0].trace)).toEqual(["DICTIONARY", "MASK", "ROUTE", "NL_TO_SQL"]);
  });
});

describe("AM-NFR1-PAR start only what is needed (USER_FORCED / NO_DOCUMENTS)", () => {
  const all = {
    HYBRID_ROUTER: { delay: 10, content: routeReply("BOTH") }, NL_TO_SQL: { delay: 100, content: sqlReply() },
    ANSWER_RATIONALE: { delay: 10, content: ratReply }, DOCS_ANSWER: { delay: 10, content: docsReply },
  };
  it("forced DOCS: no NL_TO_SQL call at all, no speculation cue", async () => {
    const h = harness(all);
    const out = await ask(h, "DOCS");
    expect(out.kind).toBe("answered");
    expect(h.gw.of("NL_TO_SQL")).toHaveLength(0);
    expect(h.gw.of("HYBRID_ROUTER")).toHaveLength(0);
    expect(h.hy.decideCalls).toEqual([{ requested: "DOCS", withCue: false }]);
    expect(specOf((out as { body: { trace: [] } }).body.trace)).toBeUndefined();
  });
  it("forced SQL: no retrieval", async () => {
    const h = harness(all);
    const out = await ask(h, "SQL");
    expect(out.kind).toBe("answered");
    expect(h.hy.retrieved).toHaveLength(0);
  });
  it("forced BOTH: RETRIEVE and NL_TO_SQL start together after the (instant) route; nothing speculative", async () => {
    const h = harness(all, { retrieveMs: 100 });
    const t0 = Date.now();
    const out = await ask(h, "BOTH");
    if (out.kind !== "answered") throw new Error(out.kind);
    expect(Math.abs(h.hy.retrieved[0].start - h.gw.of("NL_TO_SQL")[0].start)).toBeLessThan(40);
    expect(Date.now() - t0).toBeLessThan(260); // 100 ‖ 100 + 10 ‖ 10, not 100 + 100 + 10 + 10 + overhead
    expect(specOf(out.body.trace)).toBeUndefined();
    expect(steps(out.body.trace)).toEqual(["DICTIONARY", "MASK", "ROUTE", "RETRIEVE", "NL_TO_SQL", "VALIDATE", "EXECUTE", "RATIONALE", "DOCS_ANSWER"]);
  });
  it("NO_DOCUMENTS: no speculative retrieval (the cue is never given)", async () => {
    const h = harness(all, { noDocs: true });
    const out = await ask(h);
    expect(out.kind).toBe("answered");
    expect(h.hy.retrieved).toHaveLength(0);
    expect(h.gw.of("NL_TO_SQL")).toHaveLength(1);
  });
});

describe("AM-NFR1-PAR concurrent finish (BOTH)", () => {
  it("DOCS_ANSWER starts before RATIONALE ends; trace keeps RATIONALE then DOCS_ANSWER", async () => {
    const h = harness({
      HYBRID_ROUTER: { delay: 10, content: routeReply("BOTH") }, NL_TO_SQL: { delay: 10, content: sqlReply() },
      ANSWER_RATIONALE: { delay: 200, content: ratReply }, DOCS_ANSWER: { delay: 150, content: docsReply },
    });
    const out = await ask(h);
    if (out.kind !== "answered") throw new Error(out.kind);
    const [rat] = h.gw.of("ANSWER_RATIONALE");
    const [docs] = h.gw.of("DOCS_ANSWER");
    expect(docs.start).toBeLessThan(rat.end);
    expect(Math.abs(docs.start - rat.start)).toBeLessThan(40);
    const t = out.body.trace;
    expect(steps(t).slice(-2)).toEqual(["RATIONALE", "DOCS_ANSWER"]);
    // the docs call saw the masked SQL facts (rows masked before either call)
    expect(docs.user).toContain("TOTAL ROWS: 1");
    expect(docs.user).not.toContain(CANARY_PHONE);
    expect(out.body.rationale).toBe("Counted rows.");
  });

  it("RATIONALE fails → 503 ANSWER_RATIONALE; the concurrent DOCS_ANSWER is aborted and recorded as discarded", async () => {
    const h = harness({
      HYBRID_ROUTER: { delay: 10, content: routeReply("BOTH") }, NL_TO_SQL: { delay: 10, content: sqlReply() },
      ANSWER_RATIONALE: { delay: 30, status: 500 }, DOCS_ANSWER: { delay: 400, content: docsReply },
    });
    const out = await ask(h);
    expect(out.kind).toBe("llm_unavailable");
    expect(h.gw.of("DOCS_ANSWER")[0].aborted).toBe(true);
    const log = h.logs[0];
    expect(log.rejectReason).toMatch(/^ANSWER_RATIONALE /);
    expect(log.rowsSample).not.toBeNull(); // as sequential: masked sample kept, rows not returned
    expect(steps(log.trace)).toEqual(["DICTIONARY", "MASK", "ROUTE", "RETRIEVE", "NL_TO_SQL", "VALIDATE", "EXECUTE", "RATIONALE"]);
    expect(specOf(log.trace)!.discarded).toEqual([{ step: "DOCS_ANSWER", state: "aborted", durationMs: expect.any(Number) }]);
    expect(log.citations).toEqual([]);
    expect(log.promptVersion).not.toContain("DOCS_ANSWER");
  });

  it("DOCS_ANSWER fails → 503 DOCS_ANSWER (D-5.5), as sequential", async () => {
    const h = harness({
      HYBRID_ROUTER: { delay: 10, content: routeReply("BOTH") }, NL_TO_SQL: { delay: 10, content: sqlReply() },
      ANSWER_RATIONALE: { delay: 30, content: ratReply }, DOCS_ANSWER: { delay: 10, status: 500 },
    });
    const out = await ask(h);
    expect(out.kind).toBe("llm_unavailable");
    expect(h.logs[0].rejectReason).toMatch(/^DOCS_ANSWER /);
  });

  it("BOTH with retrieval down: SQL-only answer with the notice, no DOCS_ANSWER call", async () => {
    const h = harness({
      HYBRID_ROUTER: { delay: 10, content: routeReply("BOTH") }, NL_TO_SQL: { delay: 10, content: sqlReply() }, ANSWER_RATIONALE: { delay: 10, content: ratReply },
    }, { retrieveDown: true });
    const out = await ask(h);
    if (out.kind !== "answered") throw new Error(out.kind);
    expect(out.body.notices).toEqual(["RETRIEVAL_UNAVAILABLE"]);
    expect(h.gw.of("DOCS_ANSWER")).toHaveLength(0);
  });
});

describe("AM-NFR1-PAR masking of speculative and concurrent calls", () => {
  it("every provider payload — the aborted speculative NL_TO_SQL included — carries no canary; retrieval gets the masked question", async () => {
    for (const route of ["SQL", "DOCS", "BOTH"] as const) {
      const h = harness({
        HYBRID_ROUTER: { delay: 60, content: routeReply(route) }, NL_TO_SQL: { delay: route === "DOCS" ? 300 : 30, content: sqlReply() },
        ANSWER_RATIONALE: { delay: 20, content: ratReply }, DOCS_ANSWER: { delay: 20, content: docsReply },
      });
      const out = await ask(h);
      expect(out.kind).toBe("answered");
      expect(h.gw.of("NL_TO_SQL")).toHaveLength(1); // the speculative call was made on every route
      for (const f of h.gw.fetches) {
        expect(f.raw).not.toContain(CANARY_PHONE);
        expect(f.raw).not.toContain(CANARY_NAME);
        expect(f.raw).not.toContain(DOC_PHONE); // document mode masks excerpt values too
      }
      for (const r of h.hy.retrieved) {
        expect(r.q).not.toContain(CANARY_PHONE);
        expect(r.q).toContain("[PHONE_1]");
      }
      expect(h.gw.of("NL_TO_SQL")[0].user).toContain("[PHONE_1]");
    }
  });
});

describe("AM-NFR1-PAR with speculativeStart false (kavach-api setting after the conductor's load run)", () => {
  it("AUTO → DOCS: no NL_TO_SQL call at all; AUTO → BOTH: NL_TO_SQL starts after the router, DOCS_ANSWER still alongside RATIONALE", async () => {
    const d = harness({ HYBRID_ROUTER: { delay: 50, content: routeReply("DOCS") }, DOCS_ANSWER: { delay: 10, content: docsReply } }, { spec: false });
    const outD = await ask(d);
    if (outD.kind !== "answered") throw new Error(outD.kind);
    expect(d.gw.of("NL_TO_SQL")).toHaveLength(0);
    expect(specOf(outD.body.trace)).toBeUndefined();

    const b = harness({
      HYBRID_ROUTER: { delay: 50, content: routeReply("BOTH") }, NL_TO_SQL: { delay: 10, content: sqlReply() },
      ANSWER_RATIONALE: { delay: 150, content: ratReply }, DOCS_ANSWER: { delay: 150, content: docsReply },
    }, { spec: false });
    const outB = await ask(b);
    if (outB.kind !== "answered") throw new Error(outB.kind);
    const [router] = b.gw.of("HYBRID_ROUTER");
    const [gen] = b.gw.of("NL_TO_SQL");
    expect(gen.start).toBeGreaterThanOrEqual(router.end);
    const [rat] = b.gw.of("ANSWER_RATIONALE");
    const [docs] = b.gw.of("DOCS_ANSWER");
    expect(docs.start).toBeLessThan(rat.end);
    expect(b.gw.fetches).toHaveLength(4);
  });
});

describe("AM-NFR1-PAR off (parallelHybrid false): sequential order, no speculative field", () => {
  it("AUTO → BOTH runs strictly in series", async () => {
    const h = harness({
      HYBRID_ROUTER: { delay: 60, content: routeReply("BOTH") }, NL_TO_SQL: { delay: 60, content: sqlReply() },
      ANSWER_RATIONALE: { delay: 60, content: ratReply }, DOCS_ANSWER: { delay: 60, content: docsReply },
    }, { parallel: false });
    const out = await ask(h);
    if (out.kind !== "answered") throw new Error(out.kind);
    const f = h.gw.fetches;
    for (let i = 1; i < f.length; i++) expect(f[i].start).toBeGreaterThanOrEqual(f[i - 1].end);
    expect(h.hy.decideCalls[0].withCue).toBe(false);
    expect(specOf(out.body.trace)).toBeUndefined();
    expect(steps(out.body.trace)).toEqual(["DICTIONARY", "MASK", "ROUTE", "RETRIEVE", "NL_TO_SQL", "VALIDATE", "EXECUTE", "RATIONALE", "DOCS_ANSWER"]);
  });
});

describe("gateway llmRoute caller abort (RouteCallRequest.signal)", () => {
  const req = (gw: ReturnType<typeof gateway>, signal: AbortSignal) => gw.llm.llmRoute({
    useCase: "NL_TO_SQL", vars: { allowed_functions: "count" },
    parts: [{ type: "text", source: "user", text: `QUESTION: phone ${CANARY_PHONE}` }],
    schema: { required: ["sql"], types: { sql: "string" } }, maskContext: createMaskContext("r"), temperature: 0, maxTokens: 64, timeoutMs: 5000,
    entityType: "kavach.query_log", entityId: "q1", signal,
  });

  it("in-flight abort → LlmCallAbortedError (not LLM_UNAVAILABLE), no retry, masked request, prediction row { aborted } not a failure", async () => {
    const gw = gateway({ NL_TO_SQL: { delay: 300, content: sqlReply() } }, 2);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 30);
    const err = await req(gw, ctl.signal).then(() => null, (e: unknown) => e);
    expect(isLlmCallAbortedError(err)).toBe(true);
    expect(isLlmUnavailableError(err)).toBe(false);
    expect(err).toMatchObject({ useCase: "NL_TO_SQL", promptVersion: "NL_TO_SQL@1", sent: true });
    expect(gw.fetches).toHaveLength(1); // max_retries 2, yet no retry after a caller abort
    expect(gw.fetches[0].raw).not.toContain(CANARY_PHONE);
    await settle();
    expect(gw.predictions).toHaveLength(1);
    expect(JSON.parse(String(gw.predictions[0][7]))).toEqual({ aborted: true });
    expect(gw.predictions[0][9]).toBe(false);
  });

  it("already aborted → no provider call, no prediction row", async () => {
    const gw = gateway({ NL_TO_SQL: { delay: 10, content: sqlReply() } });
    const ctl = new AbortController();
    ctl.abort();
    const err = await req(gw, ctl.signal).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: "LLM_CALL_ABORTED", sent: false });
    expect(gw.fetches).toHaveLength(0);
    await settle();
    expect(gw.predictions).toHaveLength(0);
  });

  it("aborts never open the circuit: 8 aborted calls, then a normal call succeeds", async () => {
    const gw = gateway({ NL_TO_SQL: { delay: 200, content: sqlReply() } });
    for (let i = 0; i < 8; i++) {
      const ctl = new AbortController();
      setTimeout(() => ctl.abort(), 5);
      await req(gw, ctl.signal).catch(() => undefined);
    }
    const ok = await req(gw, new AbortController().signal);
    expect(ok.data).toMatchObject({ sql: SQL_OK });
  });
});
