/**
 * PPB-007 (AM-PPB007, port of AM-GEMINI-31) — legacy Gemini adapter in services/llm-provider.ts.
 * Stub fetch + mocked db only (no network, no real key): key in the x-goog-api-key header and never in the URL,
 * default model gemini-3.1-pro-preview, thinkingConfig from GEMINI_THINKING_LEVEL (default low) for gemini-3*,
 * every non-thought text part joined.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockQuery = vi.fn();
vi.mock("../db", () => ({ query: (...args: unknown[]) => mockQuery(...args) }));
vi.mock("@puda/api-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@puda/api-core")>()),
  logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn(),
}));

import {
  llmComplete, testProvider, invalidateProviderCache, getActiveProvider, geminiThinkingLevel,
  DEFAULT_GEMINI_MODEL, GEMINI_THINKING_HEADROOM, type LlmProviderConfig,
} from "../services/llm-provider";

const TEST_KEY = "test-key";
const BASE = "https://gemini.test.invalid/v1beta";

type Call = { url: string; headers: Record<string, string>; body: Record<string, any>; raw: string };
let calls: Call[];

function stubFetch(replyBody: unknown) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const raw = String(init.body ?? "");
    calls.push({ url: String(url), headers: { ...(init.headers as Record<string, string>) }, body: JSON.parse(raw), raw });
    return new Response(JSON.stringify(replyBody), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
}

function geminiReply(parts: Array<Record<string, unknown>>, finishReason = "STOP") {
  return { candidates: [{ content: { role: "model", parts }, finishReason }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 } };
}

function geminiRow(modelId: string): LlmProviderConfig {
  return {
    config_id: "cfg-gemini", provider: "gemini", display_name: "Gemini", api_base_url: BASE, api_key_enc: TEST_KEY,
    model_id: modelId, is_active: true, is_default: true, max_tokens: 1024, temperature: 0.3, timeout_ms: 5000,
    max_retries: 0, config_jsonb: {},
  };
}

/** db: llm_provider_config returns `row` (or no rows), llm_system_prompt none, prediction-log inserts succeed. */
function dbWith(row: LlmProviderConfig | null) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM llm_provider_config/.test(sql)) return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    return { rows: [], rowCount: 0 };
  });
}

beforeEach(() => {
  mockQuery.mockReset();
  invalidateProviderCache();
  for (const k of ["OPEN_AI_API_KEY", "OPEN_AI_MODEL", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GEMINI_MODEL", "GEMINI_THINKING_LEVEL"]) {
    vi.stubEnv(k, "");
  }
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("Gemini key travels in x-goog-api-key, never in the URL", () => {
  it("llmComplete (DB row): header carries the key; URL has no key and no query string", async () => {
    dbWith(geminiRow("gemini-3.1-pro-preview"));
    stubFetch(geminiReply([{ text: "OK" }]));
    const res = await llmComplete({ messages: [{ role: "user", content: "hi" }] });
    expect(res?.content).toBe("OK");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/models/gemini-3.1-pro-preview:generateContent`);
    expect(calls[0].url).not.toContain(TEST_KEY);
    expect(calls[0].url).not.toContain("?");
    expect(calls[0].headers["x-goog-api-key"]).toBe(TEST_KEY);
    expect(calls[0].raw).not.toContain(TEST_KEY);
  });

  it("testProvider: header carries the key; URL has no key", async () => {
    stubFetch(geminiReply([{ text: "OK" }]));
    const r = await testProvider(geminiRow("gemini-3.1-pro-preview"));
    expect(r.success).toBe(true);
    expect(calls[0].url).not.toContain(TEST_KEY);
    expect(calls[0].url).not.toContain("?");
    expect(calls[0].headers["x-goog-api-key"]).toBe(TEST_KEY);
  });
});

describe("default model", () => {
  it("env fallback (no DB row, GEMINI_API_KEY only) defaults to gemini-3.1-pro-preview, not gemini-2.0-flash", async () => {
    expect(DEFAULT_GEMINI_MODEL).toBe("gemini-3.1-pro-preview");
    dbWith(null);
    vi.stubEnv("GEMINI_API_KEY", TEST_KEY);
    stubFetch(geminiReply([{ text: "OK" }]));
    expect(await getActiveProvider()).toMatchObject({ provider: "gemini", model: "gemini-3.1-pro-preview" });
    const res = await llmComplete({ messages: [{ role: "user", content: "hi" }] });
    expect(res?.model).toBe("gemini-3.1-pro-preview");
    expect(calls[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview:generateContent");
    expect(calls[0].url).not.toContain("gemini-2.0-flash");
    expect(calls[0].url).not.toContain(TEST_KEY);
    expect(calls[0].headers["x-goog-api-key"]).toBe(TEST_KEY);
  });

  it("GEMINI_MODEL still overrides the default", async () => {
    dbWith(null);
    vi.stubEnv("GEMINI_API_KEY", TEST_KEY);
    vi.stubEnv("GEMINI_MODEL", "gemini-3-flash-preview");
    stubFetch(geminiReply([{ text: "OK" }]));
    await llmComplete({ messages: [{ role: "user", content: "hi" }] });
    expect(calls[0].url).toContain("/models/gemini-3-flash-preview:generateContent");
  });
});

describe("thinkingConfig", () => {
  it("gemini-3* with GEMINI_THINKING_LEVEL unset sends thinkingLevel low plus output-token headroom", async () => {
    dbWith(geminiRow("gemini-3.1-pro-preview"));
    stubFetch(geminiReply([{ text: "OK" }]));
    await llmComplete({ messages: [{ role: "user", content: "hi" }], maxTokens: 500, temperature: 0.2 });
    expect(calls[0].body.generationConfig).toEqual({
      maxOutputTokens: 500 + GEMINI_THINKING_HEADROOM.low, temperature: 0.2, thinkingConfig: { thinkingLevel: "low" },
    });
  });

  it("GEMINI_THINKING_LEVEL=HIGH is honoured (case-insensitive)", async () => {
    vi.stubEnv("GEMINI_THINKING_LEVEL", "HIGH");
    dbWith(geminiRow("gemini-3.1-pro-preview"));
    stubFetch(geminiReply([{ text: "OK" }]));
    await llmComplete({ messages: [{ role: "user", content: "hi" }], maxTokens: 500 });
    expect(calls[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "high" });
    expect(calls[0].body.generationConfig.maxOutputTokens).toBe(500 + GEMINI_THINKING_HEADROOM.high);
  });

  it("invalid level falls back to low; parser accepts low|medium|high", () => {
    expect(geminiThinkingLevel(undefined)).toBe("low");
    expect(geminiThinkingLevel("extreme")).toBe("low");
    expect(geminiThinkingLevel(" Medium ")).toBe("medium");
  });

  it("non-gemini-3 models get no thinkingConfig", async () => {
    dbWith(geminiRow("gemini-2.5-flash"));
    stubFetch(geminiReply([{ text: "OK" }]));
    await llmComplete({ messages: [{ role: "user", content: "hi" }], maxTokens: 500, temperature: 0.2 });
    expect(calls[0].body.generationConfig).toEqual({ maxOutputTokens: 500, temperature: 0.2 });
  });
});

describe("response parsing joins every non-thought text part", () => {
  it("multi-part reply is joined; thought parts are excluded", async () => {
    dbWith(geminiRow("gemini-3.1-pro-preview"));
    stubFetch(geminiReply([
      { text: "planning the answer...", thought: true },
      { text: "{\"a\":" },
      { text: "1}" },
    ]));
    const res = await llmComplete({ messages: [{ role: "user", content: "hi" }] });
    expect(res?.content).toBe("{\"a\":1}");
    expect(res?.promptTokens).toBe(11);
    expect(res?.outputTokens).toBe(7);
  });

  it("MAX_TOKENS with only thought parts is a failure (null -> caller falls back), not an empty answer", async () => {
    dbWith(geminiRow("gemini-3.1-pro-preview"));
    stubFetch(geminiReply([{ text: "thinking...", thought: true }], "MAX_TOKENS"));
    const res = await llmComplete({ messages: [{ role: "user", content: "hi" }] });
    expect(res).toBeNull();
  });
});

describe("PPB-007 follow-up: keyless DB row takes only its own provider's env key", () => {
  it("a keyless gemini row never receives the OpenAI key", async () => {
    vi.stubEnv("OPEN_AI_API_KEY", "openai-test-key");
    dbWith({ ...geminiRow(DEFAULT_GEMINI_MODEL), api_key_enc: null });
    stubFetch(geminiReply([{ text: "ok" }]));
    await llmComplete({ messages: [{ role: "user", content: "hi" }] }).catch(() => null);
    for (const c of calls) {
      expect(c.headers["x-goog-api-key"] ?? "").not.toBe("openai-test-key");
      expect(c.url).not.toContain("openai-test-key");
    }
  });
  it("a keyless gemini row uses GEMINI_API_KEY; openai rows use OPEN_AI_API_KEY", async () => {
    vi.stubEnv("OPEN_AI_API_KEY", "openai-test-key");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    dbWith({ ...geminiRow(DEFAULT_GEMINI_MODEL), api_key_enc: null });
    stubFetch(geminiReply([{ text: "ok" }]));
    await llmComplete({ messages: [{ role: "user", content: "hi" }] }).catch(() => null);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0].headers["x-goog-api-key"]).toBe("gemini-test-key");
  });
});
