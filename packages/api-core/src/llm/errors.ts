/**
 * Typed gateway failures (LLD FR-004 §5.2, SU-GATEWAY-ROUTES).
 *
 * New KAVACH call paths (llmRoute, embed, vision) throw LlmUnavailableError instead of returning null.
 * The legacy llmComplete / llmCompleteJson keep returning null (PUDA contract, gap-analysis X-01).
 */
import type { LlmUseCase } from "./llm-provider";

export type LlmUnavailableCause =
  | "NO_PROVIDER"
  | "CIRCUIT_OPEN"
  | "TIMEOUT"
  | "UPSTREAM_STATUS"
  | "PARSE_FAILED"
  | "BAD_SHAPE"
  | "NO_PROMPT";

export class LlmUnavailableError extends Error {
  readonly code = "LLM_UNAVAILABLE" as const;
  constructor(
    readonly useCase: LlmUseCase,
    readonly promptVersion: string,
    readonly provider: string,
    readonly model: string,
    readonly cause: LlmUnavailableCause,
    /** optional non-secret detail (e.g. EMBEDDING BAD_SHAPE: { dimensions } observed — start-up probe, LLD FR-005 D-5.9) */
    readonly detail?: Record<string, unknown>,
  ) {
    super(`LLM_UNAVAILABLE: ${useCase} ${cause}`);
    this.name = "LlmUnavailableError";
  }
}

export function isLlmUnavailableError(err: unknown): err is LlmUnavailableError {
  return err instanceof LlmUnavailableError || (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "LLM_UNAVAILABLE" && "cause" in err && "useCase" in err);
}

/**
 * AM-NFR1-PAR: the CALLER cancelled the call through RouteCallRequest.signal (e.g. a speculative NL_TO_SQL discarded
 * because the route is DOCS). Not a gateway failure: the circuit is not charged, the call is not retried, and the
 * prediction-log row (written only when the request had already left the process) records { aborted: true } with
 * fallback_used = false. Deliberately NOT an LlmUnavailableError, so no caller maps it to 503 LLM_UNAVAILABLE.
 */
export class LlmCallAbortedError extends Error {
  readonly code = "LLM_CALL_ABORTED" as const;
  constructor(readonly useCase: LlmUseCase, readonly promptVersion: string, /** the request had left the process */ readonly sent: boolean) {
    super(`LLM_CALL_ABORTED: ${useCase}`);
    this.name = "LlmCallAbortedError";
  }
}

export function isLlmCallAbortedError(err: unknown): err is LlmCallAbortedError {
  return err instanceof LlmCallAbortedError || (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "LLM_CALL_ABORTED");
}
