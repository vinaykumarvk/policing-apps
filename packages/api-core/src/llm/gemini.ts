/**
 * Gemini request helpers shared by the chat adapter (llm-provider.ts), vision (vision.ts) and embed (embed.ts).
 *
 * AM-GEMINI-31 (ENV-GEMINI_MODEL, ENV-GEMINI_THINKING_LEVEL):
 * - the API key travels in the x-goog-api-key header, never in the URL query string;
 * - Gemini 3.x models get generationConfig.thinkingConfig.thinkingLevel (low | medium | high; unset/invalid → low),
 *   plus output-token headroom because thought tokens count against maxOutputTokens;
 * - replies join every non-thought text part; MAX_TOKENS with no answer text is an error, never an empty answer.
 * No dependencies on the rest of the gateway (keeps llm-provider ↔ vision free of import cycles).
 */

export type GeminiThinkingLevel = "low" | "medium" | "high";
const GEMINI_THINKING_LEVELS: readonly GeminiThinkingLevel[] = ["low", "medium", "high"];

/**
 * Extra output-token headroom per thinking level for Gemini 3.x. Thought tokens count against maxOutputTokens
 * (measured 400-1,200 per NL-to-SQL call at the default level, ~420 at low), so the headroom is added on top of the
 * caller's budget and the visible answer keeps its full allowance.
 */
export const GEMINI_THINKING_HEADROOM: Readonly<Record<GeminiThinkingLevel, number>> = { low: 2048, medium: 4096, high: 8192 };

/** ENV-GEMINI_THINKING_LEVEL: low | medium | high (case-insensitive); unset or invalid → low. */
export function geminiThinkingLevel(raw: string | undefined = process.env.GEMINI_THINKING_LEVEL): GeminiThinkingLevel {
  const v = (raw ?? "").trim().toLowerCase();
  return (GEMINI_THINKING_LEVELS as readonly string[]).includes(v) ? (v as GeminiThinkingLevel) : "low";
}

export function isGemini3Model(modelId: string): boolean {
  return /^(models\/)?gemini-3/.test(modelId ?? "");
}

/** Gemini request headers — the key travels in x-goog-api-key, never in the URL. */
export function geminiHeaders(apiKey: string | null | undefined): Record<string, string> {
  return { "Content-Type": "application/json", "x-goog-api-key": apiKey || "" };
}

/** generationConfig for a Gemini model: thinkingConfig + token headroom only for gemini-3*. */
export function geminiGenerationConfig(modelId: string, maxTokens: number, temperature: number): Record<string, unknown> {
  if (!isGemini3Model(modelId)) return { maxOutputTokens: maxTokens, temperature };
  const thinkingLevel = geminiThinkingLevel();
  return {
    maxOutputTokens: maxTokens + GEMINI_THINKING_HEADROOM[thinkingLevel],
    temperature,
    thinkingConfig: { thinkingLevel },
  };
}

/** Thrown when a Gemini reply hit MAX_TOKENS with no answer text (all output spent on thinking). */
export class GeminiTruncatedError extends Error {
  constructor(readonly outputTokens?: number) {
    super("Gemini response finished with MAX_TOKENS and no answer text");
    this.name = "GeminiTruncatedError";
  }
}

/** Parse a generateContent reply: all non-thought text parts of candidate 0 joined; MAX_TOKENS + no text → throws. */
export function parseGeminiResponse(json: unknown): { content: string; promptTokens?: number; outputTokens?: number } {
  const j = (json ?? {}) as Record<string, unknown>;
  const candidates = j.candidates as Array<Record<string, unknown>> | undefined;
  const candidate = Array.isArray(candidates) ? candidates[0] : undefined;
  const content = candidate?.content as Record<string, unknown> | undefined;
  const parts = Array.isArray(content?.parts) ? (content.parts as Array<Record<string, unknown>>) : [];
  const usage = j.usageMetadata as Record<string, number> | undefined;
  const text = parts
    .filter((p) => p && p.thought !== true && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("");
  if (!text.trim() && candidate?.finishReason === "MAX_TOKENS") throw new GeminiTruncatedError(usage?.candidatesTokenCount);
  return { content: text, promptTokens: usage?.promptTokenCount, outputTokens: usage?.candidatesTokenCount };
}
