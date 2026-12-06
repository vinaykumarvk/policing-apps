/**
 * AM-NFR1-HEDGE — hedged requests in the gateway route layer (LLD FR-004 "Amendment AM-NFR1-HEDGE", SU-GATEWAY-ROUTES v3).
 * Fake provider = the real gateway (createLlmProvider) over a fetch stub whose n-th request answers after a scripted
 * delay (or hangs / fails) and honours the AbortSignal. Small thresholds via the env seam; real timers. No network,
 * no database, synthetic canary values only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createLlmProvider } from "../llm/llm-provider";
import { LlmUnavailableError, isLlmCallAbortedError } from "../llm/errors";
import { createMaskContext } from "../llm/pii-masker";
import { chainBudgetMs, hedgePolicy, hedgesInFlight, HEDGE_DEFAULT_AFTER_MS, type HedgeInfo } from "../llm/hedge";
import type { RouteCallRequest } from "../llm/route-call";
import { runNlQuery, type NlQueryRouteDeps, type NlQueryLogEntry, type NlDictionary } from "../routes/nl-query-routes";
import { abortError, clearProviderEnv, TEST_KEY } from "./llm-test-stubs";

const CANARY_PHONE = "9000012345";
const CANARY_NAME = "Canary Venkatesh";
const GOOD = JSON.stringify({ sql: "SELECT count(*) AS n FROM cctns.t_person", tables: ["cctns.t_person"], assumptions: [] });
const RAT = JSON.stringify({ answer: "There are 3.", rationale: "Counted rows.", language: "en" });

/** per request (in send order): answer after `delay` ms; `hang` never answers; `status` = HTTP error; `content` = reply */
type Step = { delay?: number; hang?: boolean; status?: number; content?: string; netError?: boolean };
interface Rec { n: number; url: string; raw: string; headers: Record<string, string>; start: number; end: number; aborted: boolean }

let hostSeq = 0;
function gateway(steps: Step[] | ((n: number) => Step), o: { env?: NodeJS.ProcessEnv; maxRetries?: number; timeoutMs?: number } = {}) {
  const fetches: Rec[] = [];
  const predictions: unknown[][] = [];
  const baseUrl = `https://hedge-${++hostSeq}.gateway.test/v1`;
  const queryFn = async (text: string, params?: unknown[]) => {
    if (text.includes("FROM llm_provider_config")) {
      return {
        rows: [{
          config_id: "cfg-1", provider: "openai", display_name: "stub", api_base_url: baseUrl, api_key_enc: TEST_KEY,
          model_id: "stub-model", is_active: true, is_default: true, max_tokens: 2048, temperature: 0.3,
          timeout_ms: o.timeoutMs ?? 30_000, max_retries: o.maxRetries ?? 0, config_jsonb: {},
        }],
        rowCount: 1,
      };
    }
    if (text.includes("FROM llm_system_prompt")) {
      const uc = String(params?.[0]);
      const text = uc === "NL_TO_SQL" ? "SQL-PROMPT Functions: {{allowed_functions}}" : `${uc}-PROMPT in {{language_name}} ({{language_code}}).`;
      return { rows: [{ prompt_text: text, version: 1 }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO model_prediction_log")) predictions.push(params ?? []);
    return { rows: [], rowCount: 0 };
  };
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const n = fetches.length;
    const rec: Rec = { n, url: String(url), raw: String(init?.body ?? ""), headers: { ...((init?.headers ?? {}) as Record<string, string>) }, start: Date.now(), end: 0, aborted: false };
    fetches.push(rec);
    const s = typeof steps === "function" ? steps(n) : (steps[n] ?? { hang: true });
    await new Promise<void>((resolve, reject) => {
      const t = s.hang ? undefined : setTimeout(resolve, s.delay ?? 0);
      const onAbort = () => { if (t) clearTimeout(t); rec.aborted = true; rec.end = Date.now(); reject(abortError()); };
      if (init?.signal?.aborted) return onAbort();
      init?.signal?.addEventListener("abort", onAbort, { once: true });
    });
    rec.end = Date.now();
    if (s.netError) throw new TypeError("fetch failed");
    if (s.status) return new Response("{}", { status: s.status, headers: { "Content-Type": "application/json" } });
    return new Response(JSON.stringify({ choices: [{ message: { content: s.content ?? GOOD } }], usage: { prompt_tokens: 11, completion_tokens: 7 } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  const env = { LLM_HEDGE_AFTER_MS_NL_TO_SQL: "60", ...(o.env ?? {}) };
  const llm = createLlmProvider({ queryFn, fetchFn, sleep: async () => {}, env });
  return { llm, fetches, predictions };
}

type Out = { sql: string; tables: string[]; assumptions: string[] };
function req(o: { timeoutMs?: number; signal?: AbortSignal } = {}): RouteCallRequest<Out> {
  return {
    useCase: "NL_TO_SQL",
    vars: { allowed_functions: "count" },
    parts: [
      { type: "text", source: "catalog", text: "TABLE cctns.t_person: persons" },
      { type: "text", source: "user", text: `QUESTION (en): persons like ${CANARY_NAME} with phone ${CANARY_PHONE}` },
    ],
    schema: { required: ["sql", "tables", "assumptions"], types: { sql: "string", tables: "array", assumptions: "array" } },
    maskContext: createMaskContext("req-h"),
    temperature: 0, maxTokens: 1024, timeoutMs: o.timeoutMs ?? 5000,
    entityType: "kavach.query_log", entityId: "00000000-0000-0000-0000-0000000000aa",
    ...(o.signal ? { signal: o.signal } : {}),
  };
}
const flush = () => new Promise((res) => setTimeout(res, 20));
const predictionOf = (row: unknown[]) => JSON.parse(String(row[7])) as Record<string, unknown>;

beforeEach(() => clearProviderEnv());
afterEach(() => vi.unstubAllEnvs());

describe("AM-NFR1-HEDGE policy (env)", () => {
  it("defaults per use case ≈ observed p90; embeddings / vision / other use cases never hedge", () => {
    expect(HEDGE_DEFAULT_AFTER_MS).toMatchObject({ NL_TO_SQL: expect.any(Number), ANSWER_RATIONALE: expect.any(Number), DOCS_ANSWER: expect.any(Number), HYBRID_ROUTER: expect.any(Number) });
    for (const uc of ["NL_TO_SQL", "ANSWER_RATIONALE", "DOCS_ANSWER", "HYBRID_ROUTER"] as const) {
      expect(hedgePolicy({}, uc)).toEqual({ afterMs: HEDGE_DEFAULT_AFTER_MS[uc], maxInflight: 3 });
    }
    expect(hedgePolicy({}, "EMBEDDING")).toBeNull();
    expect(hedgePolicy({ LLM_HEDGE_AFTER_MS_EMBEDDING: "100" }, "EMBEDDING")).toBeNull();
    expect(hedgePolicy({}, "VISION_ANALYSIS")).toBeNull();
    expect(hedgePolicy({}, "CLASSIFICATION")).toBeNull();
  });
  it("overrides, per-use-case off (0), invalid values fall back, kill switch", () => {
    expect(hedgePolicy({ LLM_HEDGE_AFTER_MS_NL_TO_SQL: "4500", LLM_HEDGE_MAX_INFLIGHT: "5" }, "NL_TO_SQL")).toEqual({ afterMs: 4500, maxInflight: 5 });
    expect(hedgePolicy({ LLM_HEDGE_AFTER_MS_NL_TO_SQL: "0" }, "NL_TO_SQL")).toBeNull();
    expect(hedgePolicy({ LLM_HEDGE_AFTER_MS_NL_TO_SQL: "abc", LLM_HEDGE_MAX_INFLIGHT: "0" }, "NL_TO_SQL")).toEqual({ afterMs: HEDGE_DEFAULT_AFTER_MS.NL_TO_SQL, maxInflight: 3 });
    for (const off of ["false", "0", "off", "FALSE", "no"]) expect(hedgePolicy({ LLM_HEDGE_ENABLED: off }, "NL_TO_SQL")).toBeNull();
    expect(hedgePolicy({ LLM_HEDGE_ENABLED: "true" }, "NL_TO_SQL")).not.toBeNull();
  });
  it("shared deadline = the original chain's worst case", () => {
    expect(chainBudgetMs(8000, 2)).toBe(3 * 8000 + 1000 + 2000);
    expect(chainBudgetMs(4000, 0)).toBe(4000);
  });
});

describe("AM-NFR1-HEDGE gateway behaviour", () => {
  it("fires after the threshold; the first successful reply (the hedge) is used; the original is aborted", async () => {
    const g = gateway([{ delay: 2000 }, { delay: 30 }]);
    const t0 = Date.now();
    const r = await g.llm.llmRoute<Out>(req());
    const ms = Date.now() - t0;
    expect(r.data.sql).toContain("cctns.t_person");
    expect(g.fetches).toHaveLength(2);
    expect(g.fetches[1].start - g.fetches[0].start).toBeGreaterThanOrEqual(55);
    expect(ms).toBeLessThan(600);
    expect(g.fetches[0].aborted).toBe(true);
    expect(r.hedge).toEqual({ hedged: true, winner: "hedge", firedAfterMs: expect.any(Number) });
    expect(r.hedge!.firedAfterMs).toBeGreaterThanOrEqual(55);
  });

  it("the original can still win after the hedge fired; the hedge is then aborted", async () => {
    const g = gateway([{ delay: 120 }, { delay: 2000 }]);
    const r = await g.llm.llmRoute<Out>(req());
    expect(r.hedge?.winner).toBe("original");
    expect(g.fetches).toHaveLength(2);
    expect(g.fetches[1].aborted).toBe(true);
  });

  it("the aborted loser is not a failure: one prediction row {hedged, aborted}, fallback_used false, circuit untouched", async () => {
    // 7 hedged calls in a row whose original loses (CB_THRESHOLD = 5): a failure count would open / half-open the circuit
    let n = 0;
    const g2 = gateway(() => (n++ % 2 === 0 ? { delay: 3000 } : { delay: 20 }));
    for (let i = 0; i < 7; i++) {
      const r = await g2.llm.llmRoute<Out>(req());
      expect(r.hedge?.winner).toBe("hedge"); // still hedging ⇒ the breaker stayed closed (no half-open, no open)
    }
    expect(g2.fetches).toHaveLength(14);
    await flush();
    const rows = g2.predictions.map(predictionOf);
    const loserRows = rows.filter((p) => p.aborted === true);
    expect(loserRows).toHaveLength(7);
    for (const p of loserRows) expect(p).toEqual({ hedged: true, aborted: true, request: "original" });
    for (const row of g2.predictions) expect(row[9]).toBe(false); // fallback_used
    const winners = rows.filter((p) => p.aborted !== true);
    expect(winners).toHaveLength(7);
    for (const p of winners) expect(p.hedge).toMatchObject({ hedged: true, winner: "hedge" });
  });

  it("no hedge when the reply is fast", async () => {
    const g = gateway([{ delay: 10 }]);
    const r = await g.llm.llmRoute<Out>(req());
    await new Promise((res) => setTimeout(res, 120)); // past the threshold: nothing else is sent
    expect(g.fetches).toHaveLength(1);
    expect(r.hedge).toBeUndefined();
    await flush();
    expect(g.predictions).toHaveLength(1);
    expect(predictionOf(g.predictions[0]).hedge).toBeUndefined();
  });

  it("no hedge while the circuit is half-open (a recent failure not yet cleared by a success)", async () => {
    const g = gateway([{ status: 503 }, { delay: 250 }, { delay: 10 }]);
    await expect(g.llm.llmRoute<Out>(req())).rejects.toBeInstanceOf(LlmUnavailableError);
    const r = await g.llm.llmRoute<Out>(req()); // slow, but the breaker is not closed → no hedge
    expect(r.hedge).toBeUndefined();
    expect(g.fetches).toHaveLength(2);
  });

  it("no hedge (and no call at all) while the circuit is open", async () => {
    const g = gateway(() => ({ status: 503 }));
    for (let i = 0; i < 5; i++) await expect(g.llm.llmRoute<Out>(req())).rejects.toBeInstanceOf(LlmUnavailableError);
    const sent = g.fetches.length;
    await expect(g.llm.llmRoute<Out>(req())).rejects.toMatchObject({ cause: "CIRCUIT_OPEN" });
    expect(g.fetches).toHaveLength(sent);
  });

  it("no hedge when the process-wide in-flight cap is reached", async () => {
    // cap 1: two slow concurrent calls → only the first gets a hedge
    const g = gateway((n) => (n < 2 ? { delay: 400 } : { delay: 300 }), { env: { LLM_HEDGE_MAX_INFLIGHT: "1" } });
    const [a, b] = await Promise.all([g.llm.llmRoute<Out>(req()), g.llm.llmRoute<Out>(req())]);
    expect(g.fetches).toHaveLength(3);
    expect([a.hedge, b.hedge].filter(Boolean)).toHaveLength(1);
    expect(hedgesInFlight()).toBe(0);
  });

  it("the shared deadline holds: hedge timeout = deadline − now; both hang → TIMEOUT at the original deadline", async () => {
    const g = gateway(() => ({ hang: true }), { env: { LLM_HEDGE_AFTER_MS_NL_TO_SQL: "100" } });
    const t0 = Date.now();
    const err = await g.llm.llmRoute<Out>(req({ timeoutMs: 1300 })).catch((e) => e);
    const ms = Date.now() - t0;
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(err.cause).toBe("TIMEOUT");
    expect((err.detail as { hedge: HedgeInfo }).hedge).toMatchObject({ hedged: true, winner: "none" });
    expect(g.fetches).toHaveLength(2);
    expect(ms).toBeGreaterThanOrEqual(1250);
    expect(ms).toBeLessThan(1600); // not 100 + 1300
    for (const f of g.fetches) expect(f.end).toBeLessThanOrEqual(t0 + 1450);
  });

  it("the hedge may outlive the original's per-attempt timeout, never the shared deadline (retries continue alongside)", async () => {
    // max_retries 1, timeout 600 → deadline 600 + 1000 (backoff, instant in tests: sleep stub) + 600; original attempts hang
    // (killed at 600 each); the hedge (sent at 60 ms) answers at 900 ms — after the original's first timeout
    const g = gateway((n) => (n === 1 ? { delay: 840 } : { hang: true }), { maxRetries: 1, timeoutMs: 600 });
    const t0 = Date.now();
    const r = await g.llm.llmRoute<Out>(req({ timeoutMs: 600 }));
    expect(r.hedge?.winner).toBe("hedge");
    expect(Date.now() - t0).toBeLessThan(1150);
    expect(g.fetches).toHaveLength(3); // original attempt 1, hedge, original attempt 2 (aborted when the hedge won)
    expect(g.fetches[0].aborted).toBe(true); // its own timeout
    expect(g.fetches[2].aborted).toBe(true); // the loser
  });

  it("no hedge when less than 1 s of the shared deadline is left at the threshold", async () => {
    const g = gateway([{ delay: 300 }], { env: { LLM_HEDGE_AFTER_MS_NL_TO_SQL: "100" } });
    const r = await g.llm.llmRoute<Out>(req({ timeoutMs: 1000 }));
    expect(r.hedge).toBeUndefined();
    expect(g.fetches).toHaveLength(1);
  });

  it("both fail → the original chain's error and retry semantics; total sends = max_retries + 2", async () => {
    // original: 3 attempts (max_retries 2) all 503; the hedge (sent at 60 ms) fails at the network level (TIMEOUT kind)
    // after the original chain gave up → UPSTREAM_STATUS (the original's), not TIMEOUT
    const g = gateway((n) => (n === 0 ? { delay: 200, status: 503 } : n === 1 ? { delay: 700, netError: true } : { delay: 10, status: 503 }), { maxRetries: 2, timeoutMs: 1500 });
    const err = await g.llm.llmRoute<Out>(req({ timeoutMs: 1500 })).catch((e) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(err.cause).toBe("UPSTREAM_STATUS");
    expect(g.fetches).toHaveLength(4);
    await flush();
    expect(g.predictions).toHaveLength(1);
    expect(g.predictions[0][9]).toBe(true); // fallback_used: one failure row, as today
  });

  it("the original fails while the hedge is in flight → the hedge's reply is used", async () => {
    const g = gateway([{ delay: 150, status: 503 }, { delay: 200 }]);
    const r = await g.llm.llmRoute<Out>(req());
    expect(r.hedge?.winner).toBe("hedge");
    expect(g.fetches).toHaveLength(2);
    expect(g.fetches.some((f) => f.aborted)).toBe(false);
  });

  it("the hedge payload is byte-identical (url, headers, body) and carries no canary PII; log rows neither", async () => {
    const g = gateway([{ delay: 1000 }, { delay: 20 }]);
    await g.llm.llmRoute<Out>(req());
    expect(g.fetches).toHaveLength(2);
    const [a, b] = g.fetches;
    expect(b.raw).toBe(a.raw);
    expect(b.url).toBe(a.url);
    expect(b.headers).toEqual(a.headers);
    for (const f of g.fetches) {
      expect(f.raw).not.toContain(CANARY_PHONE);
      expect(f.raw).not.toContain(CANARY_NAME);
      expect(f.raw).toContain("[PHONE_1]");
    }
    await flush();
    const logged = JSON.stringify(g.predictions);
    expect(logged).not.toContain(CANARY_PHONE);
    expect(logged).not.toContain(CANARY_NAME);
    expect(new Set(g.predictions.map((p) => p[11])).size).toBe(1); // one input_sha256 for both rows
  });

  it("at most one hedge per llmRoute call: the repair round does not hedge again", async () => {
    // round 0: hedge wins with non-JSON; round 1 (repair) slow → no second hedge
    const g = gateway([{ delay: 1000 }, { delay: 10, content: "not json" }, { delay: 200 }]);
    const r = await g.llm.llmRoute<Out>(req());
    expect(r.hedge?.winner).toBe("hedge");
    expect(g.fetches).toHaveLength(3);
  });

  it("kill switch LLM_HEDGE_ENABLED=false: a slow call is never hedged", async () => {
    const g = gateway([{ delay: 250 }], { env: { LLM_HEDGE_ENABLED: "false" } });
    const r = await g.llm.llmRoute<Out>(req());
    expect(r.hedge).toBeUndefined();
    expect(g.fetches).toHaveLength(1);
  });

  it("caller abort during a hedge aborts both, LlmCallAbortedError, circuit untouched", async () => {
    const g = gateway([{ hang: true }, { hang: true }, { delay: 300 }, { delay: 10 }]);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 150);
    const err = await g.llm.llmRoute<Out>(req({ signal: ctl.signal })).catch((e) => e);
    expect(isLlmCallAbortedError(err)).toBe(true);
    expect(g.fetches.slice(0, 2).every((f) => f.aborted)).toBe(true);
    // breaker still closed: the next slow call is hedged
    const r = await g.llm.llmRoute<Out>(req());
    expect(r.hedge?.winner).toBe("hedge");
  });
});

describe("AM-NFR1-HEDGE trace and query_log record the hedge on the step detail", () => {
  it("NL_TO_SQL step detail carries {hedged, winner}; RATIONALE (fast) carries none", async () => {
    // send order: NL_TO_SQL original (slow), NL_TO_SQL hedge (fast), RATIONALE (fast)
    const g = gateway([{ delay: 2000 }, { delay: 20 }, { delay: 20, content: RAT }]);
    const logs: NlQueryLogEntry[] = [];
    const dict = (): NlDictionary => ({
      state: "ready", problems: [], allowTerms: [], sha256: "abc", schemas: ["cctns"], tables: 1,
      render: ({ language }) => `DATA DICTIONARY (${language}): cctns.t_person(name_en PERSON)`,
      columnHints: () => ({ name_en: "PERSON_NAME" }),
    });
    const deps: NlQueryRouteDeps = {
      queryFn: async () => ({ rows: [], rowCount: 0 }),
      llmProvider: g.llm, dbSchemaContext: "", appId: "kavach",
      typedErrors: true, postExecutionRationale: true, requestSchema: "kavach", historyRoutes: "none", repairOnce: true, rowCap: 200,
      useCases: { generate: "NL_TO_SQL", rationale: "ANSWER_RATIONALE" },
      validateSql: (sql) => ({ ok: true, normalizedSql: sql.trim(), tables: ["cctns.t_person"] }),
      executeScoped: async () => ({ rows: [{ n: 3 }], rowCount: 1, truncated: false }),
      dictionary: async () => dict(),
      logQuery: async (e) => { logs.push(e); },
      promptVars: (uc): Record<string, string> => (uc === "NL_TO_SQL" ? { allowed_functions: "count" } : {}),
    };
    const out = await runNlQuery(deps, { requestId: "r-h", principal: { userId: "u", scopePaths: ["ap"], roles: ["sho"] }, question: `How many persons like ${CANARY_NAME}?` });
    if (out.kind !== "answered") throw new Error(out.kind);
    const gen = out.body.trace.find((t) => t.step === "NL_TO_SQL")!;
    expect(gen.detail?.hedge).toMatchObject({ hedged: true, winner: "hedge" });
    expect(out.body.trace.find((t) => t.step === "RATIONALE")!.detail?.hedge).toBeUndefined();
    expect(logs[0].trace.find((t) => t.step === "NL_TO_SQL")!.detail?.hedge).toMatchObject({ hedged: true, winner: "hedge" });
  });
});
