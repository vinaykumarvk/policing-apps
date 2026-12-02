/**
 * TC-004-01 (LLD FR-004 D-4.1, gap-analysis X-01): PUDA regression for createNlQueryRoutes.
 *
 * Lands FIRST, before any change to nl-query-routes.ts. It pins the contract PUDA (apps/api/src/app.ts)
 * and @puda/nl-assistant (useNlQuery) rely on, with none of the KAVACH hooks set:
 *   - POST /api/v1/query → 200 { summary, data, citations, source, executionTimeMs } (exact keys, in this order)
 *   - nl_query_log insert with the legacy columns
 *   - regex fallback when the LLM is unavailable / returns null / generates unsafe SQL / throws
 *   - "couldn't find an answer" 200 when nothing matches
 *   - GET /api/v1/query/history registered and scoped to the caller
 *   - 401 { error, message, statusCode } without a user
 * Uses stub providers only — no network, no database.
 */
import { describe, it, expect, beforeEach } from "vitest";
import Fastify, { FastifyInstance } from "fastify";
import { createNlQueryRoutes, type NlQueryPattern } from "../routes/nl-query-routes";
import type { LlmProvider } from "../llm/llm-provider";

type Call = { text: string; params?: unknown[] };

function makeQueryFn(calls: Call[], rowsFor: (text: string, params?: unknown[]) => any[] = () => []) {
  return async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    const rows = rowsFor(text, params);
    return { rows, rowCount: rows.length };
  };
}

function makeLlm(opts: { available: boolean; json?: unknown; throws?: boolean }) {
  const llmCompleteJsonCalls: any[] = [];
  const provider = {
    isLlmAvailable: async () => opts.available,
    llmCompleteJson: async (req: unknown) => {
      llmCompleteJsonCalls.push(req);
      if (opts.throws) throw new Error("stub provider failure");
      return opts.json === undefined ? null : { data: opts.json, raw: { content: JSON.stringify(opts.json), provider: "stub", model: "stub-1", latencyMs: 1, fallbackUsed: false } };
    },
  } as unknown as LlmProvider;
  return { provider, llmCompleteJsonCalls };
}

const PUDA_PATTERNS: NlQueryPattern[] = [
  {
    pattern: /how many applications? (?:are )?in (\w+)/i,
    sqlTemplate: "SELECT count(*)::int AS total FROM application WHERE state_id = '$1'",
    description: "Application count by state",
  },
];

async function buildApp(deps: { queryFn: any; llmProvider: LlmProvider; user?: Record<string, unknown> | null }): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (request) => {
    if (deps.user) (request as any).authUser = deps.user;
  });
  const register = createNlQueryRoutes({
    queryFn: deps.queryFn,
    llmProvider: deps.llmProvider,
    queryPatterns: PUDA_PATTERNS,
    dbSchemaContext: "application(arn, state_id)",
    appId: "puda",
    getUser: (r: any) => r.authUser || r.user,
  });
  await register(app);
  await app.ready();
  return app;
}

const USER = { userId: "officer-1", roles: ["CLERK"] };
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("createNlQueryRoutes — PUDA contract with hooks off (TC-004-01, X-01)", () => {
  let calls: Call[];
  beforeEach(() => { calls = []; });

  it("LLM path: exact response keys, LLM data, nl_query_log insert with legacy columns", async () => {
    const queryFn = makeQueryFn(calls, (text) => (text.startsWith("SELECT arn") ? [{ arn: "PUDA/2026/0001" }] : []));
    const { provider, llmCompleteJsonCalls } = makeLlm({
      available: true,
      json: { sql: "SELECT arn FROM application LIMIT 10;", summary: "One application found", citations: [{ type: "application", id: "PUDA/2026/0001", label: "PUDA/2026/0001" }] },
    });
    const app = await buildApp({ queryFn, llmProvider: provider, user: USER });

    const res = await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "list my applications" } });
    await flush();
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(Object.keys(body)).toEqual(["summary", "data", "citations", "source", "executionTimeMs"]);
    expect(body.summary).toBe("One application found");
    expect(body.data).toEqual([{ arn: "PUDA/2026/0001" }]);
    expect(body.citations).toEqual([{ type: "application", id: "PUDA/2026/0001", label: "PUDA/2026/0001" }]);
    expect(body.source).toBe("LLM");
    expect(typeof body.executionTimeMs).toBe("number");

    // one generation call with the legacy NL_QUERY use case; summary taken from the generation call
    expect(llmCompleteJsonCalls).toHaveLength(1);
    expect(llmCompleteJsonCalls[0]).toEqual({
      messages: [
        {
          role: "system",
          content: `You are a read-only SQL query generator for the puda database. Generate PostgreSQL SELECT queries only.

DATABASE SCHEMA:
application(arn, state_id)

RULES:
- ONLY generate SELECT statements. Never INSERT, UPDATE, DELETE, DROP, or any DDL.
- Always include LIMIT (max 100 rows).
- If the user asks about data you cannot query, return sql: "SELECT 'Not available' AS message".

- Return JSON with: { "sql": "...", "summary": "human-readable answer", "citations": [{"type": "entity_type", "id": "entity_id", "label": "display_label"}] }`,
        },
        { role: "user", content: "list my applications" },
      ],
      useCase: "NL_QUERY",
      maxTokens: 1024,
      temperature: 0.1,
    });

    // generated SQL executed with the trailing semicolon stripped
    expect(calls.some((c) => c.text === "SELECT arn FROM application LIMIT 10")).toBe(true);

    const log = calls.find((c) => c.text.includes("INSERT INTO nl_query_log"));
    expect(log).toBeDefined();
    expect(log!.text).toContain("(user_id, question, generated_sql, summary, citations, source, execution_time_ms, app_id, created_at)");
    expect(log!.params?.slice(0, 6)).toEqual([
      "officer-1", "list my applications", "SELECT arn FROM application LIMIT 10;", "One application found",
      JSON.stringify([{ type: "application", id: "PUDA/2026/0001", label: "PUDA/2026/0001" }]), "LLM",
    ]);
    expect(log!.params?.[7]).toBe("puda");
    await app.close();
  });

  it("LLM returns null → regex fallback (source REGEX, capture group as $1 param)", async () => {
    const queryFn = makeQueryFn(calls, (text) => (text.includes("FROM application WHERE") ? [{ total: 7 }] : []));
    const { provider } = makeLlm({ available: true, json: undefined });
    const app = await buildApp({ queryFn, llmProvider: provider, user: USER });

    const res = await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "how many applications in PB" } });
    await flush();
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(Object.keys(body)).toEqual(["summary", "data", "citations", "source", "executionTimeMs"]);
    expect(body).toMatchObject({
      summary: "Found 1 result(s) matching: Application count by state",
      data: [{ total: 7 }], citations: [], source: "REGEX",
    });
    const exec = calls.find((c) => c.text.includes("FROM application WHERE"));
    expect(exec!.text).toBe("SELECT count(*)::int AS total FROM application WHERE state_id = $1");
    expect(exec!.params).toEqual(["PB"]);
    const log = calls.find((c) => c.text.includes("INSERT INTO nl_query_log"));
    expect(log!.params?.[5]).toBe("REGEX");
    await app.close();
  });

  it("LLM unavailable → regex fallback without any LLM call", async () => {
    const queryFn = makeQueryFn(calls, (text) => (text.includes("FROM application WHERE") ? [{ total: 3 }] : []));
    const { provider, llmCompleteJsonCalls } = makeLlm({ available: false });
    const app = await buildApp({ queryFn, llmProvider: provider, user: USER });
    const res = await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "how many applications in HR" } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).source).toBe("REGEX");
    expect(llmCompleteJsonCalls).toHaveLength(0);
    await app.close();
  });

  it("unsafe generated SQL is blocked (never executed) and falls back", async () => {
    const queryFn = makeQueryFn(calls);
    const { provider } = makeLlm({ available: true, json: { sql: "DELETE FROM application", summary: "x", citations: [] } });
    const app = await buildApp({ queryFn, llmProvider: provider, user: USER });
    const res = await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "remove everything please" } });
    expect(res.statusCode).toBe(200);
    expect(calls.some((c) => c.text.startsWith("DELETE"))).toBe(false);
    expect(JSON.parse(res.payload)).toEqual({
      summary: "I couldn't find an answer to that question. Try rephrasing.",
      data: [], citations: [], source: "NONE", executionTimeMs: expect.any(Number),
    });
    await app.close();
  });

  it("multi-statement SQL is blocked", async () => {
    const queryFn = makeQueryFn(calls);
    const { provider } = makeLlm({ available: true, json: { sql: "SELECT 1; SELECT 2", summary: "x", citations: [] } });
    const app = await buildApp({ queryFn, llmProvider: provider, user: USER });
    const res = await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "anything at all" } });
    expect(JSON.parse(res.payload).source).toBe("NONE");
    expect(calls.some((c) => c.text.startsWith("SELECT 1"))).toBe(false);
    await app.close();
  });

  it("LLM throws → swallowed, 200 with fallback (legacy behaviour)", async () => {
    const queryFn = makeQueryFn(calls);
    const { provider } = makeLlm({ available: true, throws: true });
    const app = await buildApp({ queryFn, llmProvider: provider, user: USER });
    const res = await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "nothing matches this" } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).source).toBe("NONE");
    await app.close();
  });

  it("no user → 401 UNAUTHORIZED with the legacy error body", async () => {
    const { provider } = makeLlm({ available: true });
    const app = await buildApp({ queryFn: makeQueryFn(calls), llmProvider: provider, user: null });
    const res = await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "who am i" } });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.payload)).toEqual({ error: "UNAUTHORIZED", message: "Authentication required", statusCode: 401 });
    const hist = await app.inject({ method: "GET", url: "/api/v1/query/history" });
    expect(hist.statusCode).toBe(401);
    await app.close();
  });

  it("legacy body schema: question 3..1000 chars, no extra properties", async () => {
    const { provider } = makeLlm({ available: false });
    const app = await buildApp({ queryFn: makeQueryFn(calls), llmProvider: provider, user: USER });
    expect((await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "ab" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "x".repeat(1001) } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/query", payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/query", payload: { question: "abc" } })).statusCode).toBe(200);
    await app.close();
  });

  it("history route registered: caller's rows from nl_query_log, newest first, limit 50", async () => {
    const row = { query_id: "q1", question: "list", summary: "s", source: "LLM", execution_time_ms: 5, created_at: "2026-12-02T00:00:00Z" };
    const queryFn = makeQueryFn(calls, (text) => (text.includes("FROM nl_query_log") ? [row] : []));
    const { provider } = makeLlm({ available: false });
    const app = await buildApp({ queryFn, llmProvider: provider, user: USER });
    const res = await app.inject({ method: "GET", url: "/api/v1/query/history" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toEqual({ history: [row] });
    const q = calls.find((c) => c.text.includes("FROM nl_query_log"))!;
    expect(q.text).toMatch(/WHERE user_id = \$1\s+ORDER BY created_at DESC\s+LIMIT 50/);
    expect(q.params).toEqual(["officer-1"]);
    await app.close();
  });
});
