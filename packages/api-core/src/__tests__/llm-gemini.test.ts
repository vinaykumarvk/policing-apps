/**
 * AM-GEMINI-31 — Gemini 3.x gateway behaviour (ENV-GEMINI_MODEL, ENV-GEMINI_THINKING_LEVEL).
 * Stub fetch only (no network, no real key): key in the x-goog-api-key header (never the URL), thinkingConfig only
 * for gemini-3* models, level parsing, multi-part join with thought parts excluded, MAX_TOKENS + no text → error.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { LlmUnavailableError } from "../llm/errors";
import { createMaskContext } from "../llm/pii-masker";
import type { RouteCallRequest } from "../llm/route-call";
import type { VisionRequest } from "../llm/vision";
import {
  GEMINI_THINKING_HEADROOM, GeminiTruncatedError, geminiGenerationConfig, geminiThinkingLevel, isGemini3Model,
  parseGeminiResponse,
} from "../llm/gemini";
import { makeStub, openAiReply, claudeReply, geminiReply, clearProviderEnv, TEST_KEY, type Scripted } from "./llm-test-stubs";

beforeEach(() => clearProviderEnv());
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const PROMPTS = {
  NL_TO_SQL: { text: "Translate to SQL.", version: 1 },
  VISION_ANALYSIS: { text: "Describe the image in {{language_name}}.", version: 1 },
};
const GOOD = JSON.stringify({ sql: "SELECT 1", tables: [], assumptions: [] });
type Out = { sql: string; tables: string[]; assumptions: string[] };

function nlReq(): RouteCallRequest<Out> {
  return {
    useCase: "NL_TO_SQL",
    parts: [{ type: "text", source: "user", text: "QUESTION (en): how many FIRs in 2024?" }],
    schema: { required: ["sql", "tables", "assumptions"], types: { sql: "string", tables: "array", assumptions: "array" } },
    maskContext: createMaskContext("gem-1"),
    temperature: 0, maxTokens: 1024, timeoutMs: 8000,
  };
}

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
function visionReq(): VisionRequest {
  return {
    image: { bytes: PNG, mimeType: "image/png", sha256: createHash("sha256").update(PNG).digest("hex") },
    question: "What vehicle is shown?", language: "en", useCase: "VISION_ANALYSIS", imagePolicy: "testing",
    maskContext: createMaskContext("img-1"),
  };
}
const VISION_JSON = JSON.stringify({ description: "A motorcycle.", answer: null, objects: [], text: [], plates: [] });

/** gemini reply with explicit parts and finish reason */
function geminiParts(parts: Array<Record<string, unknown>>, finishReason = "STOP"): Scripted {
  return { body: { candidates: [{ content: { role: "model", parts }, finishReason }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 } } };
}
const truncated = (): Scripted => geminiParts([{ text: "thinking about the schema...", thought: true }], "MAX_TOKENS");

describe("API key travels in x-goog-api-key, never in the URL", () => {
  it("chat (llmRoute): header carries the key; URL has no query string", async () => {
    const s = makeStub({ provider: "gemini", modelId: "gemini-3.1-pro-preview", prompts: PROMPTS, replies: [geminiReply(GOOD)] });
    await s.llm.llmRoute<Out>(nlReq());
    expect(s.fetchCalls[0].url).toBe(`${s.baseUrl}/models/gemini-3.1-pro-preview:generateContent`);
    expect(s.fetchCalls[0].url).not.toContain(TEST_KEY);
    expect(s.fetchCalls[0].url).not.toContain("?");
    expect(s.fetchCalls[0].headers["x-goog-api-key"]).toBe(TEST_KEY);
    expect(s.fetchCalls[0].raw).not.toContain(TEST_KEY);
  });

  it("vision and embed: header carries the key; URL has no key", async () => {
    const v = makeStub({ provider: "gemini", modelId: "gemini-3.1-pro-preview", prompts: PROMPTS, replies: [geminiReply(VISION_JSON)] });
    await v.llm.vision(visionReq());
    expect(v.fetchCalls[0].url).toBe(`${v.baseUrl}/models/gemini-3.1-pro-preview:generateContent`);
    expect(v.fetchCalls[0].headers["x-goog-api-key"]).toBe(TEST_KEY);

    const e = makeStub({ provider: "gemini", replies: [{ body: { embeddings: [{ values: Array(1536).fill(0.1) }] } }] });
    await e.llm.embed({ texts: ["one"], useCase: "EMBEDDING" });
    expect(e.fetchCalls[0].url).not.toContain(TEST_KEY);
    expect(e.fetchCalls[0].headers["x-goog-api-key"]).toBe(TEST_KEY);
  });

  it("legacy llmComplete (global fetch) and testProvider: header, not URL", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), headers: { ...(init.headers as Record<string, string>) } });
      return new Response(JSON.stringify(geminiReplyBody("OK")), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    const s = makeStub({ provider: "gemini", modelId: "gemini-3.1-pro-preview" });
    const r = await s.llm.llmComplete({ messages: [{ role: "user", content: "hello" }] });
    expect(r?.content).toBe("OK");
    const cfg = { config_id: "c", provider: "gemini", display_name: "g", api_base_url: s.baseUrl, api_key_enc: TEST_KEY, model_id: "gemini-3.1-pro-preview", is_active: true, is_default: true, max_tokens: 100, temperature: 0, timeout_ms: 1000, max_retries: 0, config_jsonb: {} };
    expect((await s.llm.testProvider(cfg)).success).toBe(true);
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.url).not.toContain(TEST_KEY);
      expect(c.headers["x-goog-api-key"]).toBe(TEST_KEY);
    }
  });
});

function geminiReplyBody(text: string) {
  return { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } };
}

describe("ENV-GEMINI_MODEL default", () => {
  it("env fallback (no DB config) uses gemini-3.1-pro-preview when GEMINI_MODEL is unset", async () => {
    vi.stubEnv("GEMINI_API_KEY", TEST_KEY);
    vi.stubEnv("GEMINI_MODEL", "");
    const s = makeStub({ provider: null, prompts: PROMPTS, replies: [geminiReply(GOOD)] });
    const r = await s.llm.llmRoute<Out>(nlReq());
    expect(r.provider).toBe("gemini");
    expect(r.model).toBe("gemini-3.1-pro-preview");
    expect(s.fetchCalls[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview:generateContent");
    expect(s.fetchCalls[0].headers["x-goog-api-key"]).toBe(TEST_KEY);
    expect(s.fetchCalls[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
  });

  it("GEMINI_MODEL overrides the default", async () => {
    vi.stubEnv("GEMINI_API_KEY", TEST_KEY);
    vi.stubEnv("GEMINI_MODEL", "gemini-2.5-flash");
    const s = makeStub({ provider: null, prompts: PROMPTS, replies: [geminiReply(GOOD)] });
    expect((await s.llm.llmRoute<Out>(nlReq())).model).toBe("gemini-2.5-flash");
  });
});

describe("thinkingConfig only for gemini-3* models", () => {
  it("gemini-3.1-pro-preview: thinkingConfig.thinkingLevel=low + headroom on maxOutputTokens (chat)", async () => {
    const s = makeStub({ provider: "gemini", modelId: "gemini-3.1-pro-preview", prompts: PROMPTS, replies: [geminiReply(GOOD)] });
    await s.llm.llmRoute<Out>(nlReq());
    expect(s.fetchCalls[0].body.generationConfig).toEqual({
      maxOutputTokens: 1024 + GEMINI_THINKING_HEADROOM.low, temperature: 0, thinkingConfig: { thinkingLevel: "low" },
    });
  });

  it("vision on gemini-3*: thinkingConfig + headroom over the 1500 vision budget", async () => {
    vi.stubEnv("GEMINI_THINKING_LEVEL", "high");
    const s = makeStub({ provider: "gemini", modelId: "gemini-3.1-pro-preview", prompts: PROMPTS, replies: [geminiReply(VISION_JSON)] });
    await s.llm.vision(visionReq());
    expect(s.fetchCalls[0].body.generationConfig).toEqual({
      maxOutputTokens: 1500 + GEMINI_THINKING_HEADROOM.high, temperature: 0, thinkingConfig: { thinkingLevel: "high" },
    });
  });

  it("older Gemini models: no thinkingConfig, budget unchanged", async () => {
    vi.stubEnv("GEMINI_THINKING_LEVEL", "high");
    const s = makeStub({ provider: "gemini", modelId: "gemini-2.5-flash", prompts: PROMPTS, replies: [geminiReply(GOOD)] });
    await s.llm.llmRoute<Out>(nlReq());
    expect(s.fetchCalls[0].body.generationConfig).toEqual({ maxOutputTokens: 1024, temperature: 0 });
  });

  it("other providers never get thinkingConfig", async () => {
    vi.stubEnv("GEMINI_THINKING_LEVEL", "high");
    const o = makeStub({ provider: "openai", modelId: "gemini-3-lookalike", prompts: PROMPTS, replies: [openAiReply(GOOD)] });
    await o.llm.llmRoute<Out>(nlReq());
    const c = makeStub({ provider: "claude", prompts: PROMPTS, replies: [claudeReply(GOOD)] });
    await c.llm.llmRoute<Out>(nlReq());
    expect(o.fetchCalls[0].raw).not.toContain("thinking");
    expect(c.fetchCalls[0].raw).not.toContain("thinking");
  });

  it("isGemini3Model", () => {
    expect(isGemini3Model("gemini-3.1-pro-preview")).toBe(true);
    expect(isGemini3Model("models/gemini-3-flash")).toBe(true);
    expect(isGemini3Model("gemini-2.5-pro")).toBe(false);
    expect(isGemini3Model("gemini-embedding-001")).toBe(false);
  });
});

describe("GEMINI_THINKING_LEVEL parsing", () => {
  it.each([
    [undefined, "low"], ["", "low"], ["low", "low"], ["medium", "medium"], ["high", "high"],
    ["HIGH", "high"], [" Medium ", "medium"], ["minimal", "low"], ["max", "low"], ["2", "low"],
  ])("%j → %s", (raw, want) => {
    expect(geminiThinkingLevel(raw as string | undefined)).toBe(want);
  });

  it("env var drives the request (medium)", () => {
    vi.stubEnv("GEMINI_THINKING_LEVEL", "medium");
    expect(geminiGenerationConfig("gemini-3.1-pro-preview", 100, 0)).toEqual({
      maxOutputTokens: 100 + GEMINI_THINKING_HEADROOM.medium, temperature: 0, thinkingConfig: { thinkingLevel: "medium" },
    });
  });

  it("invalid env value → low", () => {
    vi.stubEnv("GEMINI_THINKING_LEVEL", "turbo");
    expect(geminiGenerationConfig("gemini-3.1-pro-preview", 100, 0)).toMatchObject({ thinkingConfig: { thinkingLevel: "low" } });
  });
});

describe("parseResponse: all non-thought text parts joined", () => {
  it("multi-part join, thought parts excluded (unit)", () => {
    const r = parseGeminiResponse({
      candidates: [{ content: { parts: [
        { text: "plan: count rows", thought: true },
        { text: "{\"sql\": \"SELECT " },
        { thoughtSignature: "opaque" },
        { text: "1\", \"tables\": [], \"assumptions\": []}" },
      ] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 9 },
    });
    expect(r.content).toBe("{\"sql\": \"SELECT 1\", \"tables\": [], \"assumptions\": []}");
    expect(JSON.parse(r.content)).toEqual(JSON.parse(GOOD));
    expect(r.content).not.toContain("plan:");
    expect(r).toMatchObject({ promptTokens: 5, outputTokens: 9 });
  });

  it("llmRoute: split JSON across parts parses; thought text never reaches the answer", async () => {
    const s = makeStub({ provider: "gemini", modelId: "gemini-3.1-pro-preview", prompts: PROMPTS, replies: [
      geminiParts([{ text: "{\"sql\":\"BAD\"}", thought: true }, { text: "{\"sql\":\"SELECT 1\"," }, { text: "\"tables\":[],\"assumptions\":[]}" }]),
    ] });
    const r = await s.llm.llmRoute<Out>(nlReq());
    expect(r.data).toEqual({ sql: "SELECT 1", tables: [], assumptions: [] });
  });

  it("vision: split JSON across parts parses; thought parts excluded", async () => {
    const half = Math.floor(VISION_JSON.length / 2);
    const s = makeStub({ provider: "gemini", modelId: "gemini-3.1-pro-preview", prompts: PROMPTS, replies: [
      geminiParts([{ text: "looking at pixels", thought: true }, { text: VISION_JSON.slice(0, half) }, { text: VISION_JSON.slice(half) }]),
    ] });
    const r = await s.llm.vision(visionReq());
    expect(r.description).toBe("A motorcycle.");
  });

  it("empty reply without MAX_TOKENS stays an empty string (other finish reasons unchanged)", () => {
    expect(parseGeminiResponse({ candidates: [{ content: { parts: [] }, finishReason: "STOP" }] }).content).toBe("");
    expect(parseGeminiResponse({}).content).toBe("");
  });
});

describe("MAX_TOKENS with no answer text → gateway error, never an empty answer", () => {
  it("unit: parseGeminiResponse throws GeminiTruncatedError", () => {
    const body = (truncated() as { body: unknown }).body;
    expect(() => parseGeminiResponse(body)).toThrow(GeminiTruncatedError);
  });

  it("unit: MAX_TOKENS with some answer text returns the text (the caller's parser decides)", () => {
    const body = (geminiParts([{ text: "x", thought: true }, { text: "{\"partial\":" }], "MAX_TOKENS") as { body: unknown }).body;
    expect(parseGeminiResponse(body).content).toBe("{\"partial\":");
  });

  it("llmRoute → LlmUnavailableError(UPSTREAM_STATUS), no repair round, logged as fallback", async () => {
    const s = makeStub({ provider: "gemini", modelId: "gemini-3.1-pro-preview", prompts: PROMPTS, replies: [truncated()] });
    const err = await s.llm.llmRoute<Out>(nlReq()).catch((e) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(err.cause).toBe("UPSTREAM_STATUS");
    expect(s.fetchCalls).toHaveLength(1);
    await new Promise((res) => setTimeout(res, 0));
    expect(s.predictionInserts).toHaveLength(1);
    expect(s.predictionInserts[0].params[9]).toBe(true);
  });

  it("vision → LlmUnavailableError(UPSTREAM_STATUS)", async () => {
    const s = makeStub({ provider: "gemini", modelId: "gemini-3.1-pro-preview", prompts: PROMPTS, replies: [truncated()] });
    const err = await s.llm.vision(visionReq()).catch((e) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(err.cause).toBe("UPSTREAM_STATUS");
  });

  it("legacy llmComplete → null (its existing failure path), not an empty answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify((truncated() as { body: unknown }).body), { status: 200, headers: { "Content-Type": "application/json" } })));
    const s = makeStub({ provider: "gemini", modelId: "gemini-3.1-pro-preview" });
    const r = await s.llm.llmComplete({ messages: [{ role: "user", content: "hello" }] });
    expect(r).toBeNull();
  });
});
