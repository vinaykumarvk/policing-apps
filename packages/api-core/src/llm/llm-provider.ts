/**
 * Provider-agnostic LLM integration layer (extracted from social-media-api).
 *
 * Supports OpenAI, Claude, Gemini, and Ollama with:
 * - Adapter pattern for each provider's API differences
 * - DB-backed config with env-var fallback
 * - Resilient fetch: timeout, retry, per-host circuit breaker
 * - Fire-and-forget prediction logging
 *
 * Dependency-injected queryFn instead of direct DB import.
 *
 * AP KAVACH additions (LLD FR-004 §5, FR-005 §4.1, FR-006 §4.3; gap C-01..C-04, X-06) — all additive:
 * - content parts on LlmMessage (text parts with a `source`, image parts)
 * - llmRoute (route-call.ts): versioned prompts, PII masking before every provider call, typed LlmUnavailableError,
 *   prediction log with prompt_version + input_sha256
 * - getSystemPromptVersioned, embed (embed.ts), vision (vision.ts)
 * The legacy llmComplete / llmCompleteJson keep their behaviour (null on failure) for PUDA and existing callers.
 */

import { createHash } from "node:crypto";
import { logInfo, logWarn, logError } from "../logging/logger";
import type { QueryFn } from "../types";
import {
  JSON_INSTRUCTION, REPAIR_PROMPT, llmRouteImpl, type GatewayInternals, type RouteCallRequest, type RouteCallResult,
} from "./route-call";
import { embedImpl, type EmbedRequest, type EmbedResult } from "./embed";
import { visionImpl, type VisionRequest, type VisionResult } from "./vision";
import { geminiHeaders, geminiGenerationConfig, parseGeminiResponse } from "./gemini";

// ── Types ────────────────────────────────────────────────────────────────────

export type LlmUseCase =
  | "CLASSIFICATION"
  | "TRANSLATION"
  | "NARCOTICS_ANALYSIS"
  | "RISK_NARRATIVE"
  | "INVESTIGATION_SUMMARY"
  | "CASE_SUMMARY"
  | "LEGAL_REFERENCES"
  | "FINAL_SUBMISSION"
  | "NL_QUERY"
  | "PAGE_AGENT"
  // AP KAVACH (SU-GATEWAY-ROUTES v2)
  | "NL_TO_SQL"
  | "ANSWER_RATIONALE"
  | "HYBRID_ROUTER"
  | "DOCS_ANSWER"
  | "VISION_ANALYSIS"
  | "EMBEDDING";

/**
 * Where a text part came from. template: regex kinds only. catalog / document: name rules in document mode
 * (AM-PPB001-6: Telugu unknown words masked only with name evidence). user / data: strict name rules.
 */
export type PartSource = "template" | "catalog" | "user" | "data" | "document";
export interface LlmTextPart { type: "text"; text: string; source: PartSource }
export interface LlmImagePart { type: "image"; bytes: Buffer; mimeType: "image/jpeg" | "image/png" | "image/webp"; sha256: string }

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  /** string for every existing caller; arrays are produced only by llmRoute / vision */
  content: string | Array<LlmTextPart | LlmImagePart>;
}

export interface LlmCompletionRequest {
  messages: LlmMessage[];
  maxTokens?: number;
  temperature?: number;
  useCase?: LlmUseCase;
  entityType?: string;
  entityId?: string;
  /** When true, inject JSON-output instruction into messages */
  jsonMode?: boolean;
  /** '<USE_CASE>@<n>' when the caller knows it (echoed in the response) */
  promptVersion?: string;
}

export interface LlmCompletionResponse {
  content: string;
  provider: string;
  model: string;
  promptTokens?: number;
  outputTokens?: number;
  latencyMs: number;
  fallbackUsed: boolean;
  /** '<USE_CASE>@<n>' when known (request.promptVersion) */
  promptVersion?: string;
  /** sha256 of the final provider messages */
  inputSha256?: string;
}

export interface LlmProviderConfig {
  config_id: string;
  provider: string;
  display_name: string;
  api_base_url: string;
  api_key_enc: string | null;
  model_id: string;
  is_active: boolean;
  is_default: boolean;
  max_tokens: number;
  temperature: number;
  timeout_ms: number;
  max_retries: number;
  config_jsonb: Record<string, unknown>;
}

export type JsonFieldSpec = {
  field: string;
  type: "string" | "number" | "object" | "array" | "boolean";
};

// ── Provider Adapters ────────────────────────────────────────────────────────

export interface LlmProviderAdapter {
  buildRequest(
    config: LlmProviderConfig,
    messages: LlmMessage[],
    maxTokens: number,
    temperature: number,
    options?: { jsonMode?: boolean },
  ): { url: string; headers: Record<string, string>; body: unknown };

  parseResponse(json: unknown): {
    content: string;
    promptTokens?: number;
    outputTokens?: number;
  };

  testPayload(): { messages: LlmMessage[]; maxTokens: number; temperature: number };
}

/** Text of a message; array content is flattened (text parts joined by a blank line; image parts dropped). */
export function textOf(content: LlmMessage["content"]): string {
  if (typeof content === "string") return content;
  return content.filter((p): p is LlmTextPart => p.type === "text").map((p) => p.text).join("\n\n");
}

type TextMessage = { role: LlmMessage["role"]; content: string };

/** Text adapters send string content only. String-content messages pass through unchanged (PUDA bodies identical). */
function flattenMessages(messages: LlmMessage[]): TextMessage[] {
  return messages.map((m) => (typeof m.content === "string" ? (m as TextMessage) : { role: m.role, content: textOf(m.content) }));
}

function injectJsonInstruction(messages: LlmMessage[]): TextMessage[] {
  const result = flattenMessages(messages);
  const sysIdx = result.findIndex((m) => m.role === "system");
  if (sysIdx >= 0) {
    result[sysIdx] = { ...result[sysIdx], content: `${result[sysIdx].content}\n\n${JSON_INSTRUCTION}` };
  } else {
    result.unshift({ role: "system", content: JSON_INSTRUCTION });
  }
  return result;
}

const OpenAiAdapter: LlmProviderAdapter = {
  buildRequest(config, messages, maxTokens, temperature, options) {
    const finalMessages = options?.jsonMode ? injectJsonInstruction(messages) : flattenMessages(messages);
    return {
      url: `${config.api_base_url}/chat/completions`,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.api_key_enc}`,
      },
      body: {
        model: config.model_id,
        messages: finalMessages,
        max_completion_tokens: maxTokens,
        temperature,
      },
    };
  },
  parseResponse(json: unknown) {
    const j = json as Record<string, unknown>;
    const choices = j.choices as Array<Record<string, unknown>>;
    const msg = choices?.[0]?.message as Record<string, unknown>;
    const usage = j.usage as Record<string, number> | undefined;
    return {
      content: (msg?.content as string) || "",
      promptTokens: usage?.prompt_tokens,
      outputTokens: usage?.completion_tokens,
    };
  },
  testPayload() {
    return { messages: [{ role: "user" as const, content: "Reply with: OK" }], maxTokens: 5, temperature: 0 };
  },
};

const ClaudeAdapter: LlmProviderAdapter = {
  buildRequest(config, messages, maxTokens, temperature, options) {
    const finalMessages = options?.jsonMode ? injectJsonInstruction(messages) : flattenMessages(messages);
    const systemMsg = finalMessages.find((m) => m.role === "system");
    const nonSystem = finalMessages.filter((m) => m.role !== "system");
    return {
      url: `${config.api_base_url}/messages`,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": config.api_key_enc || "",
        "anthropic-version": "2023-06-01",
      },
      body: {
        model: config.model_id,
        max_tokens: maxTokens,
        temperature,
        ...(systemMsg ? { system: systemMsg.content } : {}),
        messages: nonSystem.map((m) => ({ role: m.role, content: m.content })),
      },
    };
  },
  parseResponse(json: unknown) {
    const j = json as Record<string, unknown>;
    const content = j.content as Array<Record<string, unknown>>;
    const usage = j.usage as Record<string, number> | undefined;
    return {
      content: (content?.[0]?.text as string) || "",
      promptTokens: usage?.input_tokens,
      outputTokens: usage?.output_tokens,
    };
  },
  testPayload() {
    return { messages: [{ role: "user" as const, content: "Reply with: OK" }], maxTokens: 5, temperature: 0 };
  },
};

// Gemini helpers live in gemini.ts (AM-GEMINI-31: x-goog-api-key header, gemini-3* thinkingConfig, non-thought parts joined)
const GeminiAdapter: LlmProviderAdapter = {
  buildRequest(config, messages, maxTokens, temperature, options) {
    const finalMessages = options?.jsonMode ? injectJsonInstruction(messages) : flattenMessages(messages);
    const systemMsg = finalMessages.find((m) => m.role === "system");
    const nonSystem = finalMessages.filter((m) => m.role !== "system");
    return {
      url: `${config.api_base_url}/models/${config.model_id}:generateContent`,
      headers: geminiHeaders(config.api_key_enc),
      body: {
        ...(systemMsg ? { system_instruction: { parts: [{ text: systemMsg.content }] } } : {}),
        contents: nonSystem.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
        generationConfig: geminiGenerationConfig(config.model_id, maxTokens, temperature),
      },
    };
  },
  parseResponse: parseGeminiResponse,
  testPayload() {
    return { messages: [{ role: "user" as const, content: "Reply with: OK" }], maxTokens: 5, temperature: 0 };
  },
};

const OllamaAdapter: LlmProviderAdapter = {
  buildRequest(config, messages, maxTokens, temperature) {
    return {
      url: `${config.api_base_url}/api/chat`,
      headers: { "Content-Type": "application/json" },
      body: { model: config.model_id, messages: flattenMessages(messages), stream: false, options: { num_predict: maxTokens, temperature } },
    };
  },
  parseResponse(json: unknown) {
    const j = json as Record<string, unknown>;
    const msg = j.message as Record<string, unknown>;
    return {
      content: (msg?.content as string) || "",
      promptTokens: (j.prompt_eval_count as number) || undefined,
      outputTokens: (j.eval_count as number) || undefined,
    };
  },
  testPayload() {
    return { messages: [{ role: "user" as const, content: "Reply with: OK" }], maxTokens: 5, temperature: 0 };
  },
};

const ADAPTERS: Record<string, LlmProviderAdapter> = {
  openai: OpenAiAdapter,
  claude: ClaudeAdapter,
  gemini: GeminiAdapter,
  ollama: OllamaAdapter,
};

// ── Circuit Breaker (per host) ───────────────────────────────────────────────

const circuitState: Record<string, { failures: number; openUntil: number; probing?: boolean }> = {};
const CB_THRESHOLD = 5;
const CB_COOLDOWN_MS = 60_000;

function isCircuitOpen(host: string): boolean {
  const s = circuitState[host];
  if (!s) return false;
  if (s.failures >= CB_THRESHOLD && Date.now() < s.openUntil) return true;
  // Reset only when a cooldown has elapsed. (Before P08 this reset ran whenever openUntil was 0, i.e. before every
  // call, so consecutive failures never accumulated and the breaker could not open.)
  if (s.openUntil > 0 && Date.now() >= s.openUntil) { s.failures = 0; s.openUntil = 0; s.probing = true; }
  return false;
}

/**
 * AM-NFR1-HEDGE breaker state for the hedge gate: open while the cooldown runs; half-open when the host has failures
 * not yet cleared by a success, or after a cooldown until the first success; closed otherwise.
 */
function circuitStateOf(host: string): "closed" | "half-open" | "open" {
  if (isCircuitOpen(host)) return "open";
  const s = circuitState[host];
  if (!s) return "closed";
  return s.failures > 0 || s.probing ? "half-open" : "closed";
}

function recordFailure(host: string) {
  if (!circuitState[host]) circuitState[host] = { failures: 0, openUntil: 0 };
  circuitState[host].failures++;
  if (circuitState[host].failures >= CB_THRESHOLD) {
    circuitState[host].openUntil = Date.now() + CB_COOLDOWN_MS;
    logWarn("LLM circuit breaker OPEN", { host, cooldownMs: CB_COOLDOWN_MS });
  }
}

function recordSuccess(host: string) {
  if (circuitState[host]) { circuitState[host].failures = 0; circuitState[host].probing = false; }
}

// ── Resilient Fetch ──────────────────────────────────────────────────────────

async function resilientFetch(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  maxRetries: number,
): Promise<unknown> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        throw new Error(`LLM API ${res.status}: ${errBody.slice(0, 200)}`);
      }
      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxRetries) {
        const backoff = Math.min(1000 * 2 ** attempt, 8000);
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }
  throw lastError || new Error("LLM fetch failed");
}

// ── Factory ──────────────────────────────────────────────────────────────────

export interface LlmProviderDeps {
  queryFn: QueryFn;
  /** test seam for llmRoute / embed / vision (default: global fetch). Unit tests pass a stub — no live API calls. */
  fetchFn?: typeof fetch;
  /** test seam for retry backoff (default: setTimeout) */
  sleep?: (ms: number) => Promise<void>;
  /** environment (default: process.env) — LLM_VISION_MODEL, LLM_EMBEDDING_MODEL, embedding key fallbacks */
  env?: NodeJS.ProcessEnv;
}

export interface LlmProvider {
  llmComplete(request: LlmCompletionRequest): Promise<LlmCompletionResponse | null>;
  llmCompleteJson<T = Record<string, unknown>>(
    request: LlmCompletionRequest,
    requiredFields?: JsonFieldSpec[],
  ): Promise<{ data: T; raw: LlmCompletionResponse } | null>;
  isLlmAvailable(): Promise<boolean>;
  getActiveProvider(): Promise<{ available: boolean; provider?: string; model?: string; mode: "LLM" | "RULES_ONLY" }>;
  testProvider(config: LlmProviderConfig): Promise<{ success: boolean; latencyMs: number; error?: string }>;
  getSystemPrompt(useCase: LlmUseCase): Promise<string | null>;
  invalidateProviderCache(): void;
  // ── AP KAVACH gateway routes (typed failures: LlmUnavailableError, never null) ──
  /** highest active version of the use case's prompt (cache 60 s) */
  getSystemPromptVersioned(useCase: LlmUseCase): Promise<{ text: string; version: number } | null>;
  llmRoute<T>(req: RouteCallRequest<T>): Promise<RouteCallResult<T>>;
  embed(req: EmbedRequest): Promise<EmbedResult>;
  vision(req: VisionRequest): Promise<VisionResult>;
}

export function createLlmProvider(deps: LlmProviderDeps): LlmProvider {
  const { queryFn } = deps;

  // ── Config Cache ─────────────────────────────────────────────────────────
  let cachedConfig: LlmProviderConfig | null = null;
  let cacheExpiry = 0;
  const CACHE_TTL_MS = 60_000;

  function invalidateProviderCache() {
    cachedConfig = null;
    cacheExpiry = 0;
  }

  async function loadDefaultConfig(): Promise<LlmProviderConfig | null> {
    if (cachedConfig && Date.now() < cacheExpiry) return cachedConfig;

    const envKey = process.env.OPEN_AI_API_KEY;
    const envModel = process.env.OPEN_AI_MODEL || "gpt-4o";

    try {
      const res = await queryFn(
        `SELECT * FROM llm_provider_config WHERE is_default = TRUE AND is_active = TRUE LIMIT 1`,
      );
      if (res.rows.length > 0) {
        cachedConfig = res.rows[0] as unknown as LlmProviderConfig;
        if (!cachedConfig.api_key_enc && envKey) cachedConfig.api_key_enc = envKey;
        if (envModel && cachedConfig.provider === "openai") cachedConfig.model_id = envModel;
        cacheExpiry = Date.now() + CACHE_TTL_MS;
        return cachedConfig;
      }
    } catch {
      // Table may not exist yet
    }

    // Env-var fallbacks
    if (envKey) {
      cachedConfig = {
        config_id: "env-fallback", provider: "openai", display_name: "OpenAI (env)",
        api_base_url: "https://api.openai.com/v1", api_key_enc: envKey, model_id: envModel,
        is_active: true, is_default: true, max_tokens: 2048, temperature: 0.3,
        timeout_ms: 30_000, max_retries: 2, config_jsonb: {},
      };
      cacheExpiry = Date.now() + CACHE_TTL_MS;
      return cachedConfig;
    }

    const anthropicKey = process.env.ANTHROPIC_API_KEY;
    if (anthropicKey) {
      cachedConfig = {
        config_id: "env-fallback-anthropic", provider: "claude", display_name: "Claude (env)",
        api_base_url: "https://api.anthropic.com/v1", api_key_enc: anthropicKey,
        model_id: process.env.ANTHROPIC_MODEL || "claude-sonnet-4-20250514",
        is_active: true, is_default: true, max_tokens: 2048, temperature: 0.3,
        timeout_ms: 60_000, max_retries: 2, config_jsonb: {},
      };
      cacheExpiry = Date.now() + CACHE_TTL_MS;
      return cachedConfig;
    }

    const geminiKey = process.env.GEMINI_API_KEY;
    if (geminiKey) {
      cachedConfig = {
        config_id: "env-fallback-gemini", provider: "gemini", display_name: "Gemini (env)",
        api_base_url: "https://generativelanguage.googleapis.com/v1beta", api_key_enc: geminiKey,
        model_id: process.env.GEMINI_MODEL || "gemini-3.1-pro-preview",
        is_active: true, is_default: true, max_tokens: 2048, temperature: 0.3,
        timeout_ms: 30_000, max_retries: 2, config_jsonb: {},
      };
      cacheExpiry = Date.now() + CACHE_TTL_MS;
      return cachedConfig;
    }

    return null;
  }

  // ── System Prompt Cache ──────────────────────────────────────────────────
  const promptCache: Record<string, { text: string; expiry: number }> = {};

  async function getSystemPrompt(useCase: LlmUseCase): Promise<string | null> {
    const cached = promptCache[useCase];
    if (cached && Date.now() < cached.expiry) return cached.text;
    try {
      const res = await queryFn(
        `SELECT prompt_text FROM llm_system_prompt WHERE use_case = $1 AND is_active = TRUE ORDER BY version DESC LIMIT 1`,
        [useCase],
      );
      if (res.rows.length > 0) {
        const text = res.rows[0].prompt_text as string;
        promptCache[useCase] = { text, expiry: Date.now() + CACHE_TTL_MS };
        return text;
      }
    } catch {
      // Table may not exist
    }
    return null;
  }

  const versionedCache: Record<string, { value: { text: string; version: number }; expiry: number }> = {};

  async function getSystemPromptVersioned(useCase: LlmUseCase): Promise<{ text: string; version: number } | null> {
    const cached = versionedCache[useCase];
    if (cached && Date.now() < cached.expiry) return cached.value;
    try {
      const res = await queryFn(
        `SELECT prompt_text, version FROM llm_system_prompt WHERE use_case = $1 AND is_active = TRUE ORDER BY version DESC LIMIT 1`,
        [useCase],
      );
      if (res.rows.length > 0) {
        const value = { text: res.rows[0].prompt_text as string, version: Number(res.rows[0].version) };
        versionedCache[useCase] = { value, expiry: Date.now() + CACHE_TTL_MS };
        return value;
      }
    } catch {
      // Table may not exist
    }
    return null;
  }

  // ── Prediction Logging ───────────────────────────────────────────────────
  function logPrediction(response: LlmCompletionResponse, request: LlmCompletionRequest) {
    queryFn(
      `INSERT INTO model_prediction_log
         (provider, model_name, prompt_tokens, output_tokens, use_case,
          entity_type, entity_id, prediction, latency_ms, fallback_used, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
      [
        response.provider, response.model,
        response.promptTokens || null, response.outputTokens || null,
        request.useCase || null, request.entityType || null, request.entityId || null,
        JSON.stringify({ content: response.content.slice(0, 2000) }),
        response.latencyMs, response.fallbackUsed,
      ],
    ).catch((err) => logWarn("Prediction log write failed", { error: String(err) }));
  }

  // ── Core Completion ──────────────────────────────────────────────────────
  async function llmComplete(request: LlmCompletionRequest): Promise<LlmCompletionResponse | null> {
    const config = await loadDefaultConfig();
    if (!config) return null;

    const adapter = ADAPTERS[config.provider];
    if (!adapter) {
      logWarn("Unknown LLM provider", { provider: config.provider });
      return null;
    }

    let host: string;
    try { host = new URL(config.api_base_url).host; } catch { host = config.api_base_url; }

    if (isCircuitOpen(host)) {
      logWarn("LLM circuit breaker open, skipping", { host });
      return null;
    }

    const messages = [...request.messages];
    if (request.useCase && !messages.some((m) => m.role === "system")) {
      const systemPrompt = await getSystemPrompt(request.useCase);
      if (systemPrompt) messages.unshift({ role: "system", content: systemPrompt });
    }

    const maxTokens = request.maxTokens || Number(config.max_tokens) || 2048;
    const temperature = Number(request.temperature ?? config.temperature) || 0.3;
    const { url, headers: hdrs, body } = adapter.buildRequest(config, messages, maxTokens, temperature, { jsonMode: request.jsonMode });

    const start = Date.now();
    try {
      const json = await resilientFetch(url, hdrs, body, config.timeout_ms, config.max_retries);
      const parsed = adapter.parseResponse(json);
      recordSuccess(host);

      const response: LlmCompletionResponse = {
        content: parsed.content, provider: config.provider, model: config.model_id,
        promptTokens: parsed.promptTokens, outputTokens: parsed.outputTokens,
        latencyMs: Date.now() - start, fallbackUsed: false,
        ...(request.promptVersion ? { promptVersion: request.promptVersion } : {}),
        inputSha256: createHash("sha256").update(JSON.stringify(flattenMessages(messages))).digest("hex"),
      };
      logPrediction(response, request);
      logInfo("LLM completion success", { provider: config.provider, model: config.model_id, useCase: request.useCase, latencyMs: response.latencyMs });
      return response;
    } catch (err) {
      recordFailure(host);
      logError("LLM completion failed", { provider: config.provider, model: config.model_id, error: err instanceof Error ? err.message : String(err) });
      logPrediction({ content: "", provider: config.provider, model: config.model_id, latencyMs: Date.now() - start, fallbackUsed: true }, request);
      return null;
    }
  }

  // ── JSON-mode Completion ─────────────────────────────────────────────────
  async function llmCompleteJson<T = Record<string, unknown>>(
    request: LlmCompletionRequest,
    requiredFields?: JsonFieldSpec[],
  ): Promise<{ data: T; raw: LlmCompletionResponse } | null> {
    const jsonRequest = { ...request, jsonMode: true };

    const attempt = async (req: LlmCompletionRequest): Promise<{ data: T; raw: LlmCompletionResponse } | null> => {
      const result = await llmComplete(req);
      if (!result) return null;
      let parsed: T;
      try {
        let content = result.content.trim();
        if (content.startsWith("```")) content = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
        parsed = JSON.parse(content) as T;
      } catch {
        logWarn("LLM JSON parse failed", { useCase: req.useCase, content: result.content.slice(0, 200) });
        return null;
      }
      if (requiredFields) {
        const obj = parsed as Record<string, unknown>;
        for (const spec of requiredFields) {
          const val = obj[spec.field];
          if (val === undefined || val === null) return null;
          if (spec.type === "array" && !Array.isArray(val)) return null;
          if (spec.type !== "array" && typeof val !== spec.type) return null;
        }
      }
      return { data: parsed, raw: result };
    };

    const first = await attempt(jsonRequest);
    if (first) return first;

    logInfo("LLM JSON retry with repair prompt", { useCase: request.useCase });
    const repairMessages: LlmMessage[] = [
      ...jsonRequest.messages,
      { role: "user", content: REPAIR_PROMPT },
    ];
    return attempt({ ...jsonRequest, messages: repairMessages });
  }

  // ── Utility methods ──────────────────────────────────────────────────────
  async function isLlmAvailable(): Promise<boolean> {
    const config = await loadDefaultConfig();
    if (!config) return false;
    if (config.provider !== "ollama" && !config.api_key_enc) return false;
    return true;
  }

  async function getActiveProvider() {
    const config = await loadDefaultConfig();
    if (!config) return { available: false, mode: "RULES_ONLY" as const };
    return { available: true, provider: config.provider, model: config.model_id, mode: "LLM" as const };
  }

  async function testProvider(config: LlmProviderConfig): Promise<{ success: boolean; latencyMs: number; error?: string }> {
    const adapter = ADAPTERS[config.provider];
    if (!adapter) return { success: false, latencyMs: 0, error: "Unknown provider" };
    const { messages, maxTokens, temperature } = adapter.testPayload();
    const { url, headers, body } = adapter.buildRequest(config, messages, maxTokens, temperature);
    const start = Date.now();
    try {
      const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(config.timeout_ms || 15_000) });
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        return { success: false, latencyMs, error: `HTTP ${res.status}: ${errBody.slice(0, 200)}` };
      }
      const json = await res.json();
      const parsed = adapter.parseResponse(json);
      return { success: !!parsed.content, latencyMs };
    } catch (err) {
      return { success: false, latencyMs: Date.now() - start, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ── AP KAVACH gateway routes ─────────────────────────────────────────────
  const internals: GatewayInternals = {
    queryFn,
    fetchFn: deps.fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args)),
    sleep: deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))),
    env: deps.env ?? process.env,
    loadDefaultConfig,
    getSystemPromptVersioned,
    adapters: ADAPTERS,
    circuit: { isOpen: isCircuitOpen, failure: recordFailure, success: recordSuccess, state: circuitStateOf },
  };

  return {
    llmComplete, llmCompleteJson, isLlmAvailable, getActiveProvider, testProvider, getSystemPrompt, invalidateProviderCache,
    getSystemPromptVersioned,
    llmRoute: <T>(req: RouteCallRequest<T>) => llmRouteImpl<T>(internals, req),
    embed: (req: EmbedRequest) => embedImpl(internals, req),
    vision: (req: VisionRequest) => visionImpl(internals, req),
  };
}
