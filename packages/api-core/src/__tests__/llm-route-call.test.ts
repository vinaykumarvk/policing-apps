/**
 * TS-GW-UNIT-01 — gateway route layer (LLD FR-004 §5.4; TC-004-09, TC-004-10, TC-004-11).
 * Stub provider (fetch spy) + stub queryFn only: no live LLM API call, synthetic canary values.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { LlmUnavailableError } from "../llm/errors";
import { createMaskContext } from "../llm/pii-masker";
import { REPAIR_PROMPT, renderPrompt, type RouteCallRequest } from "../llm/route-call";
import { makeStub, openAiReply, claudeReply, abortError, clearProviderEnv } from "./llm-test-stubs";

const NL_PROMPT = { text: "Translate to SQL. Functions: {{allowed_functions}}.", version: 1 };
const PROMPTS = { NL_TO_SQL: NL_PROMPT };
const GOOD = JSON.stringify({ sql: "SELECT count(*) FROM cctns.t_fir_registration", tables: ["cctns.t_fir_registration"], assumptions: [] });

type Out = { sql: string; tables: string[]; assumptions: string[] };

function nlReq(ctx = createMaskContext("req-1"), extraParts: RouteCallRequest<Out>["parts"] = []): RouteCallRequest<Out> {
  return {
    useCase: "NL_TO_SQL",
    vars: { allowed_functions: "count, sum" },
    parts: [
      { type: "text", source: "catalog", text: "TABLE cctns.t_fir_registration: First Information Report registration" },
      { type: "text", source: "user", text: "QUESTION (en): FIRs where accused Canary Venkatesh called 9000012345" },
      ...extraParts,
    ],
    schema: { required: ["sql", "tables", "assumptions"], types: { sql: "string", tables: "array", assumptions: "array" } },
    maskContext: ctx,
    temperature: 0, maxTokens: 1024, timeoutMs: 8000,
    entityType: "kavach.query_log", entityId: "00000000-0000-0000-0000-000000000001",
  };
}

beforeEach(() => clearProviderEnv());
afterEach(() => vi.unstubAllEnvs());

describe("TC-004-09 llmRoute masks before the provider call (spy)", () => {
  it("provider payload has no canary; log row carries prompt_version + 64-hex input_sha256, no raw text", async () => {
    const s = makeStub({ prompts: PROMPTS, replies: [openAiReply(GOOD)] });
    const ctx = createMaskContext("req-1");
    const r = await s.llm.llmRoute<Out>(nlReq(ctx));

    expect(r.data.sql).toBe("SELECT count(*) FROM cctns.t_fir_registration");
    expect(r.promptVersion).toBe("NL_TO_SQL@1");
    expect(r.provider).toBe("openai");
    expect(r.inputSha256).toMatch(/^[0-9a-f]{64}$/);

    expect(s.fetchCalls).toHaveLength(1);
    const sent = s.fetchCalls[0].raw;
    expect(sent).not.toContain("9000012345");
    expect(sent).not.toContain("Canary Venkatesh");
    expect(sent).toContain("[PHONE_1]");
    expect(sent).toContain("[PERSON_1]");
    // catalog text kept (no name heuristics on catalog parts); template var rendered; temperature 0 passed through
    expect(sent).toContain("First Information Report registration");
    expect(sent).toContain("Functions: count, sum.");
    expect(s.fetchCalls[0].body.temperature).toBe(0);
    expect(s.fetchCalls[0].body.max_completion_tokens).toBe(1024);
    // ctx.map holds the originals, server-side only
    expect(ctx.map.get("[PHONE_1]")?.value).toBe("9000012345");

    await new Promise((res) => setTimeout(res, 0));
    expect(s.predictionInserts).toHaveLength(1);
    const { text, params } = s.predictionInserts[0];
    expect(text).toContain("prompt_version, input_sha256");
    expect(params[4]).toBe("NL_TO_SQL");
    expect(params[10]).toBe("NL_TO_SQL@1");
    expect(params[11]).toMatch(/^[0-9a-f]{64}$/);
    expect(params[11]).toBe(r.inputSha256);
    expect(params[9]).toBe(false);
    expect(params[5]).toBe("kavach.query_log");
    const logged = JSON.stringify(params);
    expect(logged).not.toContain("9000012345");
    expect(logged).not.toContain("Canary Venkatesh");
  });

  it("the repair call is masked too, and output echoing a known value is masked in the log", async () => {
    const s = makeStub({ prompts: PROMPTS, replies: [openAiReply("not json"), openAiReply(JSON.stringify({ sql: "SELECT 1 -- 9000012345", tables: [], assumptions: [] }))] });
    await s.llm.llmRoute<Out>(nlReq());
    expect(s.fetchCalls).toHaveLength(2);
    for (const c of s.fetchCalls) expect(c.raw).not.toContain("9000012345");
    await new Promise((res) => setTimeout(res, 0));
    expect(JSON.stringify(s.predictionInserts[0].params)).not.toContain("9000012345");
  });

  it("Claude adapter: masked system + user message", async () => {
    const s = makeStub({ provider: "claude", prompts: PROMPTS, replies: [claudeReply(GOOD)] });
    const r = await s.llm.llmRoute<Out>(nlReq());
    expect(r.provider).toBe("claude");
    expect(s.fetchCalls[0].url).toBe(`${s.baseUrl}/messages`);
    expect(s.fetchCalls[0].body.system).toContain("Functions: count, sum.");
    expect(s.fetchCalls[0].raw).not.toContain("9000012345");
  });
});

describe("TC-004-10 llmRoute failures are typed (never null)", () => {
  async function cause(p: Promise<unknown>): Promise<string> {
    try { await p; } catch (e) { expect(e).toBeInstanceOf(LlmUnavailableError); return (e as LlmUnavailableError).cause; }
    throw new Error("expected LlmUnavailableError, got a value");
  }

  it("TIMEOUT after max_retries + 1 attempts", async () => {
    const s = makeStub({ prompts: PROMPTS, maxRetries: 2, replies: [abortError(), abortError(), abortError()] });
    expect(await cause(s.llm.llmRoute<Out>(nlReq()))).toBe("TIMEOUT");
    expect(s.fetchCalls).toHaveLength(3);
    await new Promise((res) => setTimeout(res, 0));
    expect(s.predictionInserts[0].params[9]).toBe(true); // fallback_used
    expect(s.predictionInserts[0].params[10]).toBe("NL_TO_SQL@1");
  });

  it("UPSTREAM_STATUS on 5xx", async () => {
    const s = makeStub({ prompts: PROMPTS, maxRetries: 1, replies: [{ status: 503, body: {} }, { status: 502, body: {} }] });
    expect(await cause(s.llm.llmRoute<Out>(nlReq()))).toBe("UPSTREAM_STATUS");
    expect(s.fetchCalls).toHaveLength(2);
  });

  it("PARSE_FAILED when the reply is not JSON twice", async () => {
    const s = makeStub({ prompts: PROMPTS, replies: [openAiReply("SELECT 1"), openAiReply("still not json")] });
    expect(await cause(s.llm.llmRoute<Out>(nlReq()))).toBe("PARSE_FAILED");
    expect(s.fetchCalls).toHaveLength(2);
  });

  it("BAD_SHAPE when a required field is missing twice", async () => {
    const bad = JSON.stringify({ sql: "SELECT 1" });
    const s = makeStub({ prompts: PROMPTS, replies: [openAiReply(bad), openAiReply(bad)] });
    expect(await cause(s.llm.llmRoute<Out>(nlReq()))).toBe("BAD_SHAPE");
  });

  it("NO_PROVIDER when no config row and no env key; no provider call", async () => {
    const s = makeStub({ provider: null, prompts: PROMPTS, replies: [] });
    expect(await cause(s.llm.llmRoute<Out>(nlReq()))).toBe("NO_PROVIDER");
    expect(s.fetchCalls).toHaveLength(0);
  });

  it("NO_PROMPT when no prompt row; no provider call", async () => {
    const s = makeStub({ prompts: {}, replies: [openAiReply(GOOD)] });
    const err = await s.llm.llmRoute<Out>(nlReq()).catch((e) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(err.cause).toBe("NO_PROMPT");
    expect(err.code).toBe("LLM_UNAVAILABLE");
    expect(err.useCase).toBe("NL_TO_SQL");
    expect(s.fetchCalls).toHaveLength(0);
  });

  it("CIRCUIT_OPEN after repeated upstream failures on the host", async () => {
    const replies = Array.from({ length: 5 }, () => ({ status: 500, body: {} }));
    const s = makeStub({ prompts: PROMPTS, maxRetries: 0, replies });
    for (let i = 0; i < 5; i++) expect(await cause(s.llm.llmRoute<Out>(nlReq()))).toBe("UPSTREAM_STATUS");
    expect(await cause(s.llm.llmRoute<Out>(nlReq()))).toBe("CIRCUIT_OPEN");
    expect(s.fetchCalls).toHaveLength(5);
  });

  it("the error carries promptVersion / provider / model (query_log model column)", async () => {
    const s = makeStub({ prompts: PROMPTS, replies: [{ status: 500, body: {} }, { status: 500, body: {} }] });
    const err = (await s.llm.llmRoute<Out>(nlReq()).catch((e) => e)) as LlmUnavailableError;
    expect([err.promptVersion, err.provider, err.model]).toEqual(["NL_TO_SQL@1", "openai", "stub-model"]);
  });

  it("an unset prompt variable is a programming error, not LLM_UNAVAILABLE", async () => {
    const s = makeStub({ prompts: PROMPTS, replies: [openAiReply(GOOD)] });
    const req = { ...nlReq(), vars: {} };
    await expect(s.llm.llmRoute<Out>(req)).rejects.toThrow("PROMPT_VAR_UNSET:allowed_functions");
    expect(s.fetchCalls).toHaveLength(0);
    expect(() => renderPrompt("{{a}}-{{ b }}", { a: "1", b: "2" })).not.toThrow();
    expect(renderPrompt("{{a}}-{{ b }}", { a: "1", b: "2" })).toBe("1-2");
  });
});

describe("TC-004-11 repair call happens once", () => {
  it("first reply invalid JSON, second valid → 2 adapter calls, result returned", async () => {
    const s = makeStub({ prompts: PROMPTS, replies: [openAiReply("```json\n{not json"), openAiReply("```json\n" + GOOD + "\n```")] });
    const r = await s.llm.llmRoute<Out>(nlReq());
    expect(r.data.tables).toEqual(["cctns.t_fir_registration"]);
    expect(s.fetchCalls).toHaveLength(2);
    const msgs = s.fetchCalls[1].body.messages as Array<{ role: string; content: string }>;
    expect(msgs[msgs.length - 1]).toEqual({ role: "user", content: REPAIR_PROMPT });
    expect(s.fetchCalls[0].body.messages.some((m: { content: string }) => m.content === REPAIR_PROMPT)).toBe(false);
  });

  it("a schema-valid first reply makes exactly one call", async () => {
    const s = makeStub({ prompts: PROMPTS, replies: [openAiReply(GOOD)] });
    await s.llm.llmRoute<Out>(nlReq());
    expect(s.fetchCalls).toHaveLength(1);
  });
});

describe("getSystemPromptVersioned", () => {
  it("returns the highest active version and caches it", async () => {
    const s = makeStub({ prompts: { NL_TO_SQL: { text: "v2 text", version: 2 } } });
    expect(await s.llm.getSystemPromptVersioned("NL_TO_SQL")).toEqual({ text: "v2 text", version: 2 });
    await s.llm.getSystemPromptVersioned("NL_TO_SQL");
    const promptQueries = s.queries.filter((q) => q.text.includes("FROM llm_system_prompt"));
    expect(promptQueries).toHaveLength(1);
    expect(promptQueries[0].text).toMatch(/ORDER BY version DESC LIMIT 1/);
    expect(await s.llm.getSystemPromptVersioned("ANSWER_RATIONALE")).toBeNull();
  });
});

describe("legacy path unchanged for string content", () => {
  it("llmCompleteJson still returns null on failure (PUDA behaviour)", async () => {
    const s = makeStub({ prompts: PROMPTS, replies: [] });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    try {
      const r = await s.llm.llmCompleteJson({ messages: [{ role: "user", content: "x" }], useCase: "NL_QUERY", maxTokens: 10 });
      expect(r).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  }, 20_000);
});
