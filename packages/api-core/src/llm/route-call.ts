/**
 * Gateway route layer — llmRoute (LLD FR-004 §5.4, SU-GATEWAY-ROUTES v2, A-6).
 *
 * One call path for every KAVACH text route: versioned prompt → render → PII mask (every part, before any
 * provider call) → input hash → provider (JSON mode, one repair round) → typed failure or typed result →
 * prediction log with prompt_version + input_sha256 (shared/011). Never returns null.
 *
 * Only masked text leaves the process; ctx.map is never logged or persisted.
 */
import type {
  LlmUseCase, LlmMessage, LlmTextPart, LlmProviderConfig, LlmProviderAdapter,
} from "./llm-provider";
import type { QueryFn } from "../types";
import { LlmCallAbortedError, LlmUnavailableError, type LlmUnavailableCause } from "./errors";
import { maskWithContext, sha256Hex, type MaskContext } from "./pii-masker";
import { logInfo, logWarn } from "../logging/logger";
import { hedgePolicy, hedgedFetch, type HedgeInfo } from "./hedge";

// ── shared constants (also used by llm-provider.ts and vision.ts) ───────────

export const JSON_INSTRUCTION =
  "IMPORTANT: You MUST respond with valid JSON only. No markdown fences, no explanation, no text outside the JSON object.";

export const REPAIR_PROMPT =
  "Your previous output did not match the required JSON schema. Return ONLY corrected JSON. Do not omit required fields. Do not add markdown.";

// ── types ───────────────────────────────────────────────────────────────────

export type JsonFieldType = "string" | "number" | "array" | "object" | "boolean" | "string|null";
export interface JsonSchemaLite {
  required: string[];
  types: Record<string, JsonFieldType>;
  /** optional allowed values of a string field (e.g. HYBRID_ROUTER route ∈ SQL|DOCS|BOTH); a miss → repair → BAD_SHAPE */
  enums?: Record<string, readonly string[]>;
}

export interface RouteCallRequest<T = unknown> {
  /** not EMBEDDING / VISION_ANALYSIS (own methods) */
  useCase: LlmUseCase;
  /** template variables, e.g. { language_name: "English" } */
  vars?: Record<string, string>;
  /** user message parts in order */
  parts: LlmTextPart[];
  schema: JsonSchemaLite;
  maskContext: MaskContext;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  entityType?: string;
  entityId?: string;
  /**
   * AM-NFR1-PAR: caller cancellation (speculative work discarded). Aborted → LlmCallAbortedError (not
   * LlmUnavailableError): no retry, no repair round, circuit untouched; masking still happens before any send.
   */
  signal?: AbortSignal;
  /** phantom for T */
  readonly __t?: T;
}

export interface RouteCallResult<T> {
  data: T;
  promptVersion: string;
  provider: string;
  model: string;
  latencyMs: number;
  inputSha256: string;
  /** AM-NFR1-HEDGE: present only when a hedge request was sent; which request's reply was used */
  hedge?: HedgeInfo;
}

export interface PredictionRow {
  provider: string;
  model: string;
  promptTokens?: number;
  outputTokens?: number;
  useCase: LlmUseCase;
  entityType?: string;
  entityId?: string;
  prediction: Record<string, unknown>;
  latencyMs: number;
  fallbackUsed: boolean;
  promptVersion: string;
  inputSha256: string;
}

/** What llm-provider.ts hands to the route layer, embed and vision (one gateway, shared config/circuit/logging). */
export interface GatewayInternals {
  queryFn: QueryFn;
  fetchFn: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  env: NodeJS.ProcessEnv;
  loadDefaultConfig(): Promise<LlmProviderConfig | null>;
  getSystemPromptVersioned(useCase: LlmUseCase): Promise<{ text: string; version: number } | null>;
  adapters: Record<string, LlmProviderAdapter>;
  circuit: {
    isOpen(host: string): boolean; failure(host: string): void; success(host: string): void;
    /** AM-NFR1-HEDGE: closed = no unrecovered failure; half-open = failures below the threshold or the first call after a cooldown */
    state?(host: string): "closed" | "half-open" | "open";
  };
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** Replace {{name}} tokens; an unset token is a programming error (→ 500). */
export function renderPrompt(text: string, vars: Record<string, string> = {}): string {
  return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_m, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) throw new Error(`PROMPT_VAR_UNSET:${name}`);
    return vars[name];
  });
}

/** Parse model JSON output (strips ``` fences). undefined when not JSON. */
export function parseJsonContent(content: string): unknown {
  let c = (content ?? "").trim();
  if (c.startsWith("```")) c = c.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  try { return JSON.parse(c); } catch { return undefined; }
}

export function matchesSchema(value: unknown, schema: JsonSchemaLite): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  for (const field of schema.required) {
    if (!(field in obj)) return false;
    const t = schema.types[field];
    const v = obj[field];
    if (!t) { if (v === undefined) return false; continue; }
    if (t === "string|null") { if (v !== null && typeof v !== "string") return false; continue; }
    if (v === undefined || v === null) return false;
    if (t === "array") { if (!Array.isArray(v)) return false; continue; }
    if (t === "object") { if (typeof v !== "object" || Array.isArray(v)) return false; continue; }
    if (typeof v !== t) return false;
  }
  for (const [field, allowed] of Object.entries(schema.enums ?? {})) {
    if (field in obj && !allowed.includes(obj[field] as string)) return false;
  }
  return true;
}

export function hostOf(baseUrl: string): string {
  try { return new URL(baseUrl).host; } catch { return baseUrl; }
}

/** Network-level failure after retries. */
export class UpstreamFailure extends Error {
  constructor(readonly kind: "TIMEOUT" | "UPSTREAM_STATUS", message: string) { super(message); }
}

/** The caller's AbortSignal fired (AM-NFR1-PAR); `sent`: at least one attempt had left the process. */
export class CallerAborted extends Error {
  constructor(readonly sent: boolean) { super("aborted by caller"); }
}

/**
 * POST with timeout and retries; returns parsed JSON or throws UpstreamFailure.
 * abort / network error → TIMEOUT; non-2xx or non-JSON body → UPSTREAM_STATUS (the last attempt decides).
 * The caller's `signal` (optional) cancels the in-flight attempt and stops retrying → CallerAborted.
 */
export async function typedFetch(
  g: Pick<GatewayInternals, "fetchFn" | "sleep">,
  url: string, headers: Record<string, string>, body: unknown, timeoutMs: number, maxRetries: number, signal?: AbortSignal,
): Promise<unknown> {
  let last: UpstreamFailure = new UpstreamFailure("TIMEOUT", "no attempt");
  const retries = Math.max(0, Number(maxRetries) || 0);
  let sent = false;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new CallerAborted(sent);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      sent = true;
      const res = await g.fetchFn(url, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
      if (!res.ok) {
        last = new UpstreamFailure("UPSTREAM_STATUS", `status ${res.status}`);
      } else {
        try { return await res.json(); } catch { last = new UpstreamFailure("UPSTREAM_STATUS", "response body is not JSON"); }
      }
    } catch (err) {
      last = new UpstreamFailure("TIMEOUT", err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    if (signal?.aborted) throw new CallerAborted(sent);
    if (attempt < retries) await g.sleep(Math.min(1000 * 2 ** attempt, 8000));
  }
  throw last;
}

/**
 * adapter.parseResponse that turns an unusable provider reply (e.g. Gemini MAX_TOKENS with no answer text — all
 * output spent on thinking) into null, so the caller surfaces LLM_UNAVAILABLE instead of an empty answer.
 */
export function safeParse(
  adapter: LlmProviderAdapter, json: unknown, meta: { useCase: LlmUseCase; provider: string; model: string },
): ReturnType<LlmProviderAdapter["parseResponse"]> | null {
  try {
    return adapter.parseResponse(json);
  } catch (err) {
    logWarn("llm_unusable_response", { ...meta, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** model_prediction_log insert with prompt_version + input_sha256 (fire-and-forget; never raw input text). */
export function logRoutePrediction(queryFn: QueryFn, row: PredictionRow): void {
  try {
    queryFn(
      `INSERT INTO model_prediction_log
         (provider, model_name, prompt_tokens, output_tokens, use_case, entity_type, entity_id, prediction,
          latency_ms, fallback_used, prompt_version, input_sha256, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())`,
      [
        row.provider, row.model, row.promptTokens ?? null, row.outputTokens ?? null, row.useCase,
        row.entityType ?? null, row.entityId ?? null, JSON.stringify(row.prediction), row.latencyMs,
        row.fallbackUsed, row.promptVersion, row.inputSha256,
      ],
    ).catch((err) => logWarn("Prediction log write failed", { error: String(err), useCase: row.useCase }));
  } catch (err) {
    logWarn("Prediction log write failed", { error: String(err), useCase: row.useCase });
  }
}

/** Mask model output for the log without touching the request context's numbering. */
export function maskForLog(text: string, ctx: MaskContext): string {
  const scratch: MaskContext = {
    requestId: ctx.requestId,
    map: new Map(ctx.map),
    allowTerms: ctx.allowTerms,
    knownValues: new Map(ctx.knownValues ?? []),
  };
  // AM-PPB001-5 (S3): model output may echo or invent names, so the log copy gets the name rules too
  return maskWithContext(text, scratch, { heuristics: true, origin: "other" });
}

// ── llmRoute ────────────────────────────────────────────────────────────────

export async function llmRouteImpl<T>(g: GatewayInternals, req: RouteCallRequest<T>): Promise<RouteCallResult<T>> {
  const { useCase, maskContext: ctx } = req;
  if (useCase === "EMBEDDING" || useCase === "VISION_ANALYSIS") throw new Error(`llmRoute does not serve ${useCase}`);

  // 1. versioned prompt
  const prompt = await g.getSystemPromptVersioned(useCase);
  if (!prompt) {
    logInfo("llm_call", { useCase, promptVersion: "none", ok: false, cause: "NO_PROMPT" });
    throw new LlmUnavailableError(useCase, "none", "none", "none", "NO_PROMPT");
  }
  const promptVersion = `${useCase}@${prompt.version}`;

  // 2. render; 3. mask every part BEFORE any provider call
  const system = renderPrompt(prompt.text, req.vars);
  const maskedSystem = maskWithContext(system, ctx, { heuristics: false });
  const maskedParts = req.parts.map((p) =>
    // AM-PPB001-5 (S1/S2): catalog parts (code lists, document titles) get the name rules too; only the versioned
    // prompt template is masked with regex kinds alone
    maskWithContext(p.text, ctx, {
      heuristics: p.source !== "template",
      ...(p.source === "catalog" || p.source === "document" ? { mode: "document" as const } : {}),
    }),
  );
  const maskedUser = maskedParts.join("\n\n");

  // 4. input hash
  const inputSha256 = sha256Hex(`${maskedSystem}\u0000${maskedUser}`);

  // 5. provider
  const config = await g.loadDefaultConfig();
  const adapter = config ? g.adapters[config.provider] : undefined;
  if (!config || !adapter) {
    logInfo("llm_call", { useCase, promptVersion, ok: false, cause: "NO_PROVIDER" });
    throw new LlmUnavailableError(useCase, promptVersion, config?.provider ?? "none", config?.model_id ?? "none", "NO_PROVIDER");
  }
  const provider = config.provider;
  const model = config.model_id;
  const host = hostOf(config.api_base_url);
  if (g.circuit.isOpen(host)) {
    logInfo("llm_call", { useCase, promptVersion, provider, model, ok: false, cause: "CIRCUIT_OPEN" });
    throw new LlmUnavailableError(useCase, promptVersion, provider, model, "CIRCUIT_OPEN");
  }
  const timeoutMs = Math.min(Number(config.timeout_ms) || req.timeoutMs, req.timeoutMs);
  const maxRetries = Number(config.max_retries) || 0;

  const baseMessages: LlmMessage[] = [
    { role: "system", content: maskedSystem },
    { role: "user", content: maskedUser },
  ];

  const start = Date.now();
  let promptTokens = 0;
  let outputTokens = 0;
  let lastContent = "";
  let failCause: LlmUnavailableCause | null = null;
  let data: T | undefined;
  let aborted: CallerAborted | null = req.signal?.aborted ? new CallerAborted(false) : null;
  // AM-NFR1-HEDGE: at most one hedge per llmRoute call (the repair round never hedges once round 0 did)
  const policy = hedgePolicy(g.env, useCase);
  let hedge: HedgeInfo | undefined;
  const logHedgeLoser = (loser: "original" | "hedge") => {
    // the aborted loser had left the process (may be billed): one row, never a failure, circuit untouched
    logRoutePrediction(g.queryFn, {
      provider, model, useCase, entityType: req.entityType, entityId: req.entityId,
      prediction: { hedged: true, aborted: true, request: loser },
      latencyMs: Date.now() - start, fallbackUsed: false, promptVersion, inputSha256,
    });
  };

  for (let round = 0; round < 2 && !aborted; round++) {
    const messages: LlmMessage[] = round === 0 ? baseMessages : [...baseMessages, { role: "user", content: REPAIR_PROMPT }];
    // built ONCE per round: a hedge sends this very url / headers / body (same masked payload, same parameters)
    const { url, headers, body } = adapter.buildRequest(config, messages, req.maxTokens, req.temperature, { jsonMode: true });
    let json: unknown;
    try {
      const r = await hedgedFetch(g, url, headers, body, timeoutMs, maxRetries, req.signal, policy && !hedge ? {
        policy,
        breakerClosed: () => !g.circuit.isOpen(host) && (g.circuit.state?.(host) ?? "closed") === "closed",
        onLoserAborted: logHedgeLoser,
      } : null);
      json = r.json;
      if (r.hedge) hedge = r.hedge;
    } catch (err) {
      const h = (err as { hedge?: HedgeInfo } | null)?.hedge;
      if (h) hedge = h;
      // AM-NFR1-PAR: a caller abort is not a provider failure — the circuit is not charged
      if (err instanceof CallerAborted) { aborted = new CallerAborted(err.sent || round > 0); break; }
      g.circuit.failure(host);
      failCause = err instanceof UpstreamFailure ? err.kind : "TIMEOUT";
      break;
    }
    if (req.signal?.aborted) { aborted = new CallerAborted(true); break; }
    g.circuit.success(host);
    const parsed = safeParse(adapter, json, { useCase, provider, model });
    if (!parsed) { failCause = "UPSTREAM_STATUS"; break; }
    promptTokens += parsed.promptTokens ?? 0;
    outputTokens += parsed.outputTokens ?? 0;
    lastContent = parsed.content ?? "";
    const value = parseJsonContent(lastContent);
    if (value === undefined) { failCause = "PARSE_FAILED"; continue; }
    if (!matchesSchema(value, req.schema)) { failCause = "BAD_SHAPE"; continue; }
    data = value as T;
    failCause = null;
    break;
  }

  const latencyMs = Date.now() - start;
  if (aborted) {
    // AM-NFR1-PAR: cancelled by the caller. Nothing left the process → nothing to log. Otherwise one prediction row
    // (the masked request did reach the provider and may be billed) with { aborted: true }, never as a failure.
    if (aborted.sent) {
      logRoutePrediction(g.queryFn, {
        provider, model, promptTokens: promptTokens || undefined, outputTokens: outputTokens || undefined, useCase,
        entityType: req.entityType, entityId: req.entityId, prediction: { aborted: true, ...(hedge ? { hedge } : {}) },
        latencyMs, fallbackUsed: false, promptVersion, inputSha256,
      });
    }
    logInfo("llm_call", { useCase, promptVersion, provider, model, latencyMs, aborted: true, sent: aborted.sent, ...(hedge ? { hedge } : {}) });
    throw new LlmCallAbortedError(useCase, promptVersion, aborted.sent);
  }
  // 7. prediction log — always, success or failure
  logRoutePrediction(g.queryFn, {
    provider, model, promptTokens: promptTokens || undefined, outputTokens: outputTokens || undefined, useCase,
    entityType: req.entityType, entityId: req.entityId,
    prediction: { content: maskForLog(lastContent, ctx).slice(0, 2000), ...(hedge ? { hedge } : {}) },
    latencyMs, fallbackUsed: failCause !== null, promptVersion, inputSha256,
  });
  logInfo("llm_call", { useCase, promptVersion, provider, model, latencyMs, ok: failCause === null, cause: failCause ?? undefined, ...(hedge ? { hedge } : {}) });

  if (failCause !== null || data === undefined) {
    throw new LlmUnavailableError(useCase, promptVersion, provider, model, failCause ?? "BAD_SHAPE", hedge ? { hedge } : undefined);
  }
  return { data, promptVersion, provider, model, latencyMs, inputSha256, ...(hedge ? { hedge } : {}) };
}
