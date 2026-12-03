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
