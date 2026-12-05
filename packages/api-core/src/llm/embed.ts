/**
 * LlmProvider.embed — SU-GATEWAY-EMBED (LLD FR-005 §4.1, D-5.9; gap C-04).
 *
 * Provider: the default provider when it is openai or gemini; otherwise the first available of OPEN_AI_API_KEY,
 * GEMINI_API_KEY (Anthropic has no embedding API; Ollama is not used). Model = LLM_EMBEDDING_MODEL or
 * text-embedding-3-small (OpenAI) / gemini-embedding-001 with outputDimensionality 1536 (Gemini).
 * Texts are always PII-masked first. Batch 1..64 (callers batch). Vectors must have length 1536.
 */
import type { LlmProviderConfig } from "./llm-provider";
import { LlmUnavailableError } from "./errors";
import { createMaskContext, maskWithContext, sha256Hex, type MaskContext } from "./pii-masker";
import { typedFetch, logRoutePrediction, hostOf, UpstreamFailure, type GatewayInternals } from "./route-call";
import { logInfo } from "../logging/logger";
import { geminiHeaders } from "./gemini";

export const EMBEDDING_DIMENSIONS = 1536 as const;
export const MAX_EMBED_BATCH = 64;
export const EMBEDDING_PROMPT_VERSION = "EMBEDDING@0" as const;
const EMBED_TIMEOUT_CAP_MS = 15_000;

export interface EmbedRequest {
  texts: string[];
  useCase: "EMBEDDING";
  maskContext?: MaskContext;
  /**
   * What is being embedded (LLD FR-005 AM-005-PPB001-3): "document" — corpus chunks at ingest / re-embed, masked in
   * document mode; "question" (default, fail-closed) — anything else, masked in strict mode.
   */
  textKind?: "document" | "question";
}
export interface EmbedResult {
  vectors: number[][];
  model: string;
  dimensions: typeof EMBEDDING_DIMENSIONS;
  latencyMs: number;
  promptVersion: typeof EMBEDDING_PROMPT_VERSION;
}

interface EmbedTarget { provider: "openai" | "gemini"; baseUrl: string; apiKey: string; model: string; timeoutMs: number; maxRetries: number }

/** D-5.9 provider selection. null → no provider able to embed. */
export async function selectEmbeddingProvider(g: GatewayInternals): Promise<EmbedTarget | null> {
  const env = g.env;
  const modelFor = (p: "openai" | "gemini") => env.LLM_EMBEDDING_MODEL || (p === "openai" ? "text-embedding-3-small" : "gemini-embedding-001");
  const cfg: LlmProviderConfig | null = await g.loadDefaultConfig();
  if (cfg && (cfg.provider === "openai" || cfg.provider === "gemini") && cfg.api_key_enc) {
    return {
      provider: cfg.provider, baseUrl: cfg.api_base_url, apiKey: cfg.api_key_enc, model: modelFor(cfg.provider),
      timeoutMs: Math.min(Number(cfg.timeout_ms) || EMBED_TIMEOUT_CAP_MS, EMBED_TIMEOUT_CAP_MS), maxRetries: Number(cfg.max_retries) || 0,
    };
  }
  if (env.OPEN_AI_API_KEY) {
    return { provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: env.OPEN_AI_API_KEY, model: modelFor("openai"), timeoutMs: EMBED_TIMEOUT_CAP_MS, maxRetries: 2 };
  }
  if (env.GEMINI_API_KEY) {
    return { provider: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: env.GEMINI_API_KEY, model: modelFor("gemini"), timeoutMs: EMBED_TIMEOUT_CAP_MS, maxRetries: 2 };
  }
  return null;
}

export function buildEmbedRequest(t: EmbedTarget, maskedTexts: string[]): { url: string; headers: Record<string, string>; body: unknown } {
  if (t.provider === "openai") {
    return {
      url: `${t.baseUrl}/embeddings`,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.apiKey}` },
      body: { model: t.model, input: maskedTexts },
    };
  }
  return {
    url: `${t.baseUrl}/models/${t.model}:batchEmbedContents`,
    headers: geminiHeaders(t.apiKey),
    body: {
      requests: maskedTexts.map((text) => ({
        model: `models/${t.model}`,
        content: { parts: [{ text }] },
        outputDimensionality: EMBEDDING_DIMENSIONS,
      })),
    },
  };
}

export function parseEmbedResponse(provider: "openai" | "gemini", json: unknown): number[][] | null {
  const j = json as Record<string, unknown> | null;
  if (!j || typeof j !== "object") return null;
  const raw = provider === "openai"
    ? (Array.isArray(j.data) ? (j.data as Array<Record<string, unknown>>).map((d) => d?.embedding) : null)
    : (Array.isArray(j.embeddings) ? (j.embeddings as Array<Record<string, unknown>>).map((e) => e?.values) : null);
  if (!raw) return null;
  const out: number[][] = [];
  for (const v of raw) {
    if (!Array.isArray(v) || !v.every((x) => typeof x === "number")) return null;
    out.push(v as number[]);
  }
  return out;
}

export async function embedImpl(g: GatewayInternals, req: EmbedRequest): Promise<EmbedResult> {
  if (!Array.isArray(req.texts) || req.texts.length < 1 || req.texts.length > MAX_EMBED_BATCH) {
    throw new Error(`EMBED_BATCH_SIZE: texts must be 1..${MAX_EMBED_BATCH} (got ${req.texts?.length ?? 0}); callers batch`);
  }
  const ctx = req.maskContext ?? createMaskContext("embed");
  const doc = req.textKind === "document";
  const maskedTexts = req.texts.map((t) =>
    maskWithContext(t, ctx, doc ? { heuristics: true, origin: "document", mode: "document" } : { heuristics: true, origin: "question", mode: "strict" }),
  );
  const inputSha256 = sha256Hex(maskedTexts.join("\u0000"));

  const target = await selectEmbeddingProvider(g);
  if (!target) throw new LlmUnavailableError("EMBEDDING", EMBEDDING_PROMPT_VERSION, "none", "none", "NO_PROVIDER");
  const host = hostOf(target.baseUrl);
  if (g.circuit.isOpen(host)) throw new LlmUnavailableError("EMBEDDING", EMBEDDING_PROMPT_VERSION, target.provider, target.model, "CIRCUIT_OPEN");

  const { url, headers, body } = buildEmbedRequest(target, maskedTexts);
  const start = Date.now();
  let cause: "TIMEOUT" | "UPSTREAM_STATUS" | "BAD_SHAPE" | null = null;
  let vectors: number[][] | null = null;
  try {
    const json = await typedFetch(g, url, headers, body, target.timeoutMs, target.maxRetries);
    g.circuit.success(host);
    vectors = parseEmbedResponse(target.provider, json);
    if (!vectors || vectors.length !== maskedTexts.length || vectors.some((v) => v.length !== EMBEDDING_DIMENSIONS)) cause = "BAD_SHAPE";
  } catch (err) {
    g.circuit.failure(host);
    cause = err instanceof UpstreamFailure ? err.kind : "TIMEOUT";
  }
  const latencyMs = Date.now() - start;
  logRoutePrediction(g.queryFn, {
    provider: target.provider, model: target.model, useCase: "EMBEDDING",
    prediction: { count: maskedTexts.length, dimensions: vectors?.[0]?.length ?? null },
    latencyMs, fallbackUsed: cause !== null, promptVersion: EMBEDDING_PROMPT_VERSION, inputSha256,
  });
  logInfo("llm_call", { useCase: "EMBEDDING", promptVersion: EMBEDDING_PROMPT_VERSION, provider: target.provider, model: target.model, latencyMs, ok: cause === null, cause: cause ?? undefined });
  if (cause !== null || !vectors) {
    const dims = vectors?.[0]?.length;
    throw new LlmUnavailableError("EMBEDDING", EMBEDDING_PROMPT_VERSION, target.provider, target.model, cause ?? "BAD_SHAPE", typeof dims === "number" ? { dimensions: dims } : undefined);
  }
  return { vectors, model: target.model, dimensions: EMBEDDING_DIMENSIONS, latencyMs, promptVersion: EMBEDDING_PROMPT_VERSION };
}
