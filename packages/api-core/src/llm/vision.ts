/**
 * LlmProvider.vision — SU-GATEWAY-VISION (LLD FR-006 §4.3; gap C-04).
 *
 * Policy guard first (IMAGE_POLICY must be "testing"; anything else throws VISION_POLICY_BLOCKED before any
 * provider call). The question text is PII-masked; image bytes are sent as-is (testing policy only, BR-G2
 * exception). Provider-specific image message formats live only here. Ollama is not a vision provider.
 */
import type { LlmProviderConfig } from "./llm-provider";
import { geminiHeaders, geminiGenerationConfig } from "./gemini";
import { LlmUnavailableError, type LlmUnavailableCause } from "./errors";
import { maskWithContext, sha256Hex, type MaskContext } from "./pii-masker";
import {
  typedFetch, safeParse, logRoutePrediction, hostOf, renderPrompt, parseJsonContent, maskForLog, UpstreamFailure,
  JSON_INSTRUCTION, REPAIR_PROMPT, type GatewayInternals,
} from "./route-call";
import { logInfo } from "../logging/logger";

export type VisionMime = "image/jpeg" | "image/png" | "image/webp";
export type VisionCategory = "PERSON" | "WEAPON" | "VEHICLE" | "DRUG_PACKET" | "OTHER";

export interface VisionRequest {
  image: { bytes: Buffer; mimeType: VisionMime; sha256: string };
  question?: string;
  language?: "en" | "te";
  useCase: "VISION_ANALYSIS";
  imagePolicy: "testing" | "restricted";
  maskContext: MaskContext;
  /** optional: caller's node path recorded on question placeholders (unmaskForCaller) */
  sourceNodePath?: string;
}

export interface VisionObject { category: VisionCategory; label: string; confidence?: number; box?: [number, number, number, number] }

export interface VisionResult {
  description: string;
  answer?: string | null;
  objects: VisionObject[];
  text: string[];
  plates: string[];
  provider: string;
  model: string;
  promptVersion: string;
  latencyMs: number;
}

export const VISION_PROVIDERS = ["openai", "claude", "gemini"] as const;
const VISION_TIMEOUT_CAP_MS = 20_000;
const VISION_MAX_TOKENS = 1500;
const VISION_TEMPERATURE = 0;
const CATEGORIES: ReadonlySet<string> = new Set(["PERSON", "WEAPON", "VEHICLE", "DRUG_PACKET", "OTHER"]);

/** Provider request body for one image + one text part (TC-006-23). `repair` appends the repair instruction. */
export function buildVisionRequest(
  config: LlmProviderConfig, model: string, system: string, text: string,
  image: { bytes: Buffer; mimeType: VisionMime }, repair = false,
): { url: string; headers: Record<string, string>; body: unknown } {
  const b64 = image.bytes.toString("base64");
  const sys = `${system}\n\n${JSON_INSTRUCTION}`;
  switch (config.provider) {
    case "openai": {
      const messages: unknown[] = [
        { role: "system", content: sys },
        { role: "user", content: [{ type: "text", text }, { type: "image_url", image_url: { url: `data:${image.mimeType};base64,${b64}` } }] },
      ];
      if (repair) messages.push({ role: "user", content: REPAIR_PROMPT });
      return {
        url: `${config.api_base_url}/chat/completions`,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.api_key_enc}` },
        body: { model, messages, max_completion_tokens: VISION_MAX_TOKENS, temperature: VISION_TEMPERATURE },
      };
    }
    case "claude": {
      const content: unknown[] = [{ type: "image", source: { type: "base64", media_type: image.mimeType, data: b64 } }, { type: "text", text }];
      if (repair) content.push({ type: "text", text: REPAIR_PROMPT });
      return {
        url: `${config.api_base_url}/messages`,
        headers: { "Content-Type": "application/json", "x-api-key": config.api_key_enc || "", "anthropic-version": "2023-06-01" },
        body: { model, max_tokens: VISION_MAX_TOKENS, temperature: VISION_TEMPERATURE, system: sys, messages: [{ role: "user", content }] },
      };
    }
    case "gemini": {
      const parts: unknown[] = [{ inline_data: { mime_type: image.mimeType, data: b64 } }, { text }];
      if (repair) parts.push({ text: REPAIR_PROMPT });
      return {
        url: `${config.api_base_url}/models/${model}:generateContent`,
        headers: geminiHeaders(config.api_key_enc),
        body: {
          system_instruction: { parts: [{ text: sys }] },
          contents: [{ role: "user", parts }],
          // gemini-3*: thinkingConfig + thinking headroom on top of VISION_MAX_TOKENS (AM-GEMINI-31)
          generationConfig: geminiGenerationConfig(model, VISION_MAX_TOKENS, VISION_TEMPERATURE),
        },
      };
    }
    default:
      throw new Error(`not a vision provider: ${config.provider}`);
  }
}

/** §4.3 step 5 normalisation; null when a required field is missing (→ repair → BAD_SHAPE). */
export function normaliseVision(value: unknown): Omit<VisionResult, "provider" | "model" | "promptVersion" | "latencyMs"> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.description !== "string" || !Array.isArray(v.objects) || !Array.isArray(v.text) || !Array.isArray(v.plates)) return null;
  const objects: VisionObject[] = [];
  for (const o of v.objects) {
    if (typeof o !== "object" || o === null) continue;
    const r = o as Record<string, unknown>;
    const category = (typeof r.category === "string" && CATEGORIES.has(r.category) ? r.category : "OTHER") as VisionCategory;
    const obj: VisionObject = { category, label: typeof r.label === "string" ? r.label : "" };
    if (typeof r.confidence === "number" && r.confidence >= 0 && r.confidence <= 1) obj.confidence = r.confidence;
    if (Array.isArray(r.box) && r.box.length === 4 && r.box.every((n) => typeof n === "number" && n >= 0 && n <= 1)) {
      obj.box = r.box as [number, number, number, number];
    }
    objects.push(obj);
  }
  const text = v.text.filter((t): t is string => typeof t === "string");
  const plates = v.plates.filter((p): p is string => typeof p === "string").map((p) => p.trim().replace(/\s+/g, " ").toUpperCase());
  const answer = typeof v.answer === "string" ? v.answer : null;
  return { description: v.description, answer, objects, text, plates };
}

export async function visionImpl(g: GatewayInternals, req: VisionRequest): Promise<VisionResult> {
  // 1. policy guard — before anything else (no prompt read, no provider call)
  if (req.imagePolicy !== "testing") throw new Error("VISION_POLICY_BLOCKED");

  // 2. versioned prompt + masked question
  const useCase = "VISION_ANALYSIS" as const;
  const prompt = await g.getSystemPromptVersioned(useCase);
  if (!prompt) throw new LlmUnavailableError(useCase, "none", "none", "none", "NO_PROMPT");
  const promptVersion = `${useCase}@${prompt.version}`;
  const languageName = req.language === "te" ? "Telugu" : "English";
  const system = renderPrompt(prompt.text, { language_name: languageName, language_code: req.language ?? "en" });
  const ctx = req.maskContext;
  const maskedSystem = maskWithContext(system, ctx, { heuristics: false });
  const maskedQuestion = req.question
    ? maskWithContext(req.question, ctx, { origin: "question", heuristics: true, sourceNodePath: req.sourceNodePath })
    : null;
  const text = `QUESTION: ${maskedQuestion ?? "(none)"}`;
  const inputSha256 = sha256Hex(`${maskedSystem}\u0000${text}\u0000${req.image.sha256}`);

  // 3. provider (ollama / none → NO_PROVIDER)
  const config = await g.loadDefaultConfig();
  if (!config || !(VISION_PROVIDERS as readonly string[]).includes(config.provider)) {
    throw new LlmUnavailableError(useCase, promptVersion, config?.provider ?? "none", config?.model_id ?? "none", "NO_PROVIDER");
  }
  const model = g.env.LLM_VISION_MODEL || config.model_id;
  const host = hostOf(config.api_base_url);
  if (g.circuit.isOpen(host)) throw new LlmUnavailableError(useCase, promptVersion, config.provider, model, "CIRCUIT_OPEN");
  const timeoutMs = Math.min(Number(config.timeout_ms) || VISION_TIMEOUT_CAP_MS, VISION_TIMEOUT_CAP_MS);
  const adapter = g.adapters[config.provider];

  const start = Date.now();
  let cause: LlmUnavailableCause | null = null;
  let lastContent = "";
  let result: ReturnType<typeof normaliseVision> = null;
  let promptTokens = 0;
  let outputTokens = 0;
  for (let round = 0; round < 2; round++) {
    const { url, headers, body } = buildVisionRequest(config, model, maskedSystem, text, req.image, round === 1);
    let json: unknown;
    try {
      json = await typedFetch(g, url, headers, body, timeoutMs, Number(config.max_retries) || 0);
    } catch (err) {
      g.circuit.failure(host);
      cause = err instanceof UpstreamFailure ? err.kind : "TIMEOUT";
      break;
    }
    g.circuit.success(host);
    const parsed = safeParse(adapter, json, { useCase, provider: config.provider, model });
    if (!parsed) { cause = "UPSTREAM_STATUS"; break; }
    promptTokens += parsed.promptTokens ?? 0;
    outputTokens += parsed.outputTokens ?? 0;
    lastContent = parsed.content ?? "";
    const value = parseJsonContent(lastContent);
    if (value === undefined) { cause = "PARSE_FAILED"; continue; }
    result = normaliseVision(value);
    if (!result) { cause = "BAD_SHAPE"; continue; }
    cause = null;
    break;
  }
  const latencyMs = Date.now() - start;
  logRoutePrediction(g.queryFn, {
    provider: config.provider, model, promptTokens: promptTokens || undefined, outputTokens: outputTokens || undefined,
    useCase, prediction: { content: maskForLog(lastContent, ctx).slice(0, 2000) },
    latencyMs, fallbackUsed: cause !== null, promptVersion, inputSha256,
  });
  logInfo("llm_call", { useCase, promptVersion, provider: config.provider, model, latencyMs, ok: cause === null, cause: cause ?? undefined });
  if (cause !== null || !result) throw new LlmUnavailableError(useCase, promptVersion, config.provider, model, cause ?? "BAD_SHAPE");
  return { ...result, provider: config.provider, model, promptVersion, latencyMs };
}
