/**
 * Stub gateway environment for TS-GW-UNIT-01 tests: a fake queryFn (provider config, prompt rows, prediction-log
 * capture) and a fake fetch (scripted provider replies, every request body recorded). No network, no database,
 * no real keys — the API key below is a fixed test string.
 */
import { vi } from "vitest";
import { createLlmProvider, type LlmProvider } from "../llm/llm-provider";

export const TEST_KEY = "test-key-not-a-secret";
let hostSeq = 0;

export type Scripted = { status?: number; body?: unknown; raw?: string } | Error;

export interface StubOpts {
  provider?: "openai" | "claude" | "gemini" | "ollama" | null;
  prompts?: Record<string, { text: string; version: number }>;
  replies?: Scripted[];
  timeoutMs?: number;
  maxRetries?: number;
  modelId?: string;
  env?: NodeJS.ProcessEnv;
}

export interface Stub {
  llm: LlmProvider;
  baseUrl: string;
  fetchCalls: Array<{ url: string; body: any; raw: string; headers: Record<string, string> }>;
  predictionInserts: Array<{ text: string; params: unknown[] }>;
  queries: Array<{ text: string; params?: unknown[] }>;
}

export function abortError(): Error {
  return Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
}

export function openAiReply(content: string): Scripted {
  return { body: { choices: [{ message: { content } }], usage: { prompt_tokens: 11, completion_tokens: 7 } } };
}
export function claudeReply(content: string): Scripted {
  return { body: { content: [{ type: "text", text: content }], usage: { input_tokens: 11, output_tokens: 7 } } };
}
export function geminiReply(content: string): Scripted {
  return { body: { candidates: [{ content: { parts: [{ text: content }] } }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 } } };
}

export function makeStub(opts: StubOpts = {}): Stub {
  const provider = opts.provider === undefined ? "openai" : opts.provider;
  const baseUrl = `https://stub-${++hostSeq}.gateway.test/v1`;
  const fetchCalls: Stub["fetchCalls"] = [];
  const predictionInserts: Stub["predictionInserts"] = [];
  const queries: Stub["queries"] = [];
  const replies = [...(opts.replies ?? [])];

  const queryFn = async (text: string, params?: unknown[]) => {
    queries.push({ text, params });
    if (text.includes("FROM llm_provider_config")) {
      if (!provider) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          config_id: "cfg-1", provider, display_name: "stub", api_base_url: baseUrl, api_key_enc: TEST_KEY,
          model_id: opts.modelId ?? "stub-model", is_active: true, is_default: true, max_tokens: 2048, temperature: 0.3,
          timeout_ms: opts.timeoutMs ?? 30_000, max_retries: opts.maxRetries ?? 1, config_jsonb: {},
        }],
        rowCount: 1,
      };
    }
    if (text.includes("FROM llm_system_prompt")) {
      const p = opts.prompts?.[String(params?.[0])];
      return p ? { rows: [{ prompt_text: p.text, version: p.version }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("INSERT INTO model_prediction_log")) predictionInserts.push({ text, params: params ?? [] });
    return { rows: [], rowCount: 0 };
  };

  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const raw = String(init?.body ?? "");
    fetchCalls.push({ url: String(url), body: raw ? JSON.parse(raw) : undefined, raw, headers: { ...((init?.headers ?? {}) as Record<string, string>) } });
    const next = replies.shift();
    if (!next) throw new Error("stub: no scripted reply left");
    if (next instanceof Error) throw next;
    return new Response(next.raw ?? JSON.stringify(next.body ?? {}), { status: next.status ?? 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;

  const llm = createLlmProvider({ queryFn, fetchFn, sleep: async () => {}, env: opts.env ?? {} });
  return { llm, baseUrl, fetchCalls, predictionInserts, queries };
}

/** Neutralise real provider keys from the developer's environment for the duration of a test. */
export function clearProviderEnv(): void {
  for (const k of ["OPEN_AI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "LLM_VISION_MODEL", "LLM_EMBEDDING_MODEL"]) vi.stubEnv(k, "");
  vi.stubEnv("OPEN_AI_MODEL", "stub-model");
}
