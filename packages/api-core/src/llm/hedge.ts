/**
 * Hedged requests for the gateway route layer (AM-NFR1-HEDGE; LLD FR-004 "Amendment AM-NFR1-HEDGE"; SU-GATEWAY-ROUTES v3).
 *
 * A logical provider call (one llmRoute round: the attempt chain of typedFetch with its timeout and retries) that has
 * not returned after `afterMs` gets ONE identical second request — the very same url / headers / body object the
 * original was built from (same masked payload, same parameters; nothing is re-rendered or re-masked). The first
 * successful reply wins and the other request is aborted through its AbortController.
 *
 * Budget guards: at most one hedge per llmRoute call (the caller passes `allowed` only once); none while the host's
 * circuit is open or half-open (any unrecovered failure); none while `maxInflight` hedges are already in flight
 * process-wide; none when less than HEDGE_MIN_REMAINING_MS of the shared deadline is left.
 *
 * Shared deadline: deadline = start + the original chain's worst case ((retries + 1) × timeoutMs + Σ backoff). The
 * hedge is a single attempt (never retried) whose timeout is deadline − now: it may outlive the original's per-attempt
 * timeout — catching a reply that is slow but alive while the original chain retries — but never the deadline, so
 * hedging never extends a call.
 *
 * Failure semantics: the hedge never touches the circuit (the route layer charges it once per logical call, as
 * before). If the original fails while the hedge is in flight, the hedge's reply is still awaited; if both fail, the
 * ORIGINAL chain's error is thrown — the same UpstreamFailure (TIMEOUT / UPSTREAM_STATUS) as without hedging.
 *
 * Worst case per llmRoute round: (max_retries + 1) original attempts + 1 hedge = max_retries + 2 sends, at most two
 * in flight at once; the D-4.7 / JSON repair round of the same llmRoute call never hedges.
 */
import type { LlmUseCase } from "./llm-provider";
import { typedFetch, CallerAborted, type GatewayInternals } from "./route-call";

/** ENV-LLM_HEDGE_AFTER_MS_<USE_CASE> defaults (ms; 0 = no hedging for that use case). */
export const HEDGE_DEFAULT_AFTER_MS: Readonly<Partial<Record<LlmUseCase, number>>> = {
  NL_TO_SQL: 8000,
  ANSWER_RATIONALE: 8000,
  DOCS_ANSWER: 8000,
  HYBRID_ROUTER: 6000,
};
/** ENV-LLM_HEDGE_MAX_INFLIGHT default: process-wide cap on hedge requests in flight. */
export const HEDGE_DEFAULT_MAX_INFLIGHT = 3;
/** a hedge needs at least this much of the shared deadline left to be worth sending */
export const HEDGE_MIN_REMAINING_MS = 1000;

export interface HedgePolicy { afterMs: number; maxInflight: number }

/** What the route layer records on the step detail, the prediction row and query_log (no content, ever). */
export interface HedgeInfo {
  hedged: true;
  /** which request's reply was used; "none" when both failed (or the caller aborted) */
  winner: "original" | "hedge" | "none";
  /** ms after the round started when the hedge was sent */
  firedAfterMs: number;
}

function truthyOff(raw: string | undefined): boolean {
  return /^(0|false|off|no)$/i.test((raw ?? "").trim());
}

/**
 * The hedge policy of a use case, or null (off). ENV-LLM_HEDGE_ENABLED=false is the global kill switch;
 * ENV-LLM_HEDGE_AFTER_MS_<USE_CASE> overrides the default threshold (0 = off); ENV-LLM_HEDGE_MAX_INFLIGHT (≥ 1) caps
 * hedges in flight process-wide. EMBEDDING and VISION_ANALYSIS are never hedged (their own call paths).
 */
export function hedgePolicy(env: NodeJS.ProcessEnv, useCase: LlmUseCase): HedgePolicy | null {
  if (truthyOff(env.LLM_HEDGE_ENABLED)) return null;
  if (useCase === "EMBEDDING" || useCase === "VISION_ANALYSIS") return null;
  const raw = env[`LLM_HEDGE_AFTER_MS_${useCase}`];
  const parsed = raw !== undefined && raw.trim() !== "" ? Number(raw) : NaN;
  const afterMs = Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : (HEDGE_DEFAULT_AFTER_MS[useCase] ?? 0);
  if (afterMs <= 0) return null;
  const capRaw = Number(env.LLM_HEDGE_MAX_INFLIGHT);
  const maxInflight = Number.isFinite(capRaw) && capRaw >= 1 ? Math.trunc(capRaw) : HEDGE_DEFAULT_MAX_INFLIGHT;
  return { afterMs, maxInflight };
}

/** Worst-case duration of a typedFetch chain (attempt timeouts + backoff sleeps): the shared deadline. */
export function chainBudgetMs(timeoutMs: number, maxRetries: number): number {
  const retries = Math.max(0, Number(maxRetries) || 0);
  let backoff = 0;
  for (let a = 0; a < retries; a++) backoff += Math.min(1000 * 2 ** a, 8000);
  return (retries + 1) * Math.max(1, timeoutMs) + backoff;
}

// process-wide hedge accounting (one Node process = one api replica)
let inflight = 0;
/** hedges currently in flight in this process (tests / diagnostics) */
export function hedgesInFlight(): number { return inflight; }

export interface HedgeRequest {
  policy: HedgePolicy;
  /** breaker gate, evaluated when the threshold passes: true ⇔ the host's circuit is closed (not open, not half-open) */
  breakerClosed: () => boolean;
  /** an aborted loser that had been sent (the route layer logs one prediction row {hedged, aborted}) */
  onLoserAborted?: (loser: "original" | "hedge") => void;
}

export interface HedgedFetchResult { json: unknown; hedge?: HedgeInfo }

type Settled = { ok: true; json: unknown } | { ok: false; err: unknown };
const settle = (p: Promise<unknown>): Promise<Settled> => p.then((json) => ({ ok: true as const, json }), (err) => ({ ok: false as const, err }));

function linked(signal?: AbortSignal): { ctl: AbortController; unlink: () => void } {
  const ctl = new AbortController();
  if (!signal) return { ctl, unlink: () => {} };
  if (signal.aborted) { ctl.abort(); return { ctl, unlink: () => {} }; }
  const on = () => ctl.abort();
  signal.addEventListener("abort", on, { once: true });
  return { ctl, unlink: () => signal.removeEventListener("abort", on) };
}

/**
 * typedFetch with at most one hedge. Without `hedge` it IS typedFetch. Throws exactly what typedFetch throws:
 * UpstreamFailure (the original chain's) or CallerAborted (the caller's signal).
 */
export async function hedgedFetch(
  g: Pick<GatewayInternals, "fetchFn" | "sleep">,
  url: string, headers: Record<string, string>, body: unknown, timeoutMs: number, maxRetries: number,
  signal: AbortSignal | undefined, hedge: HedgeRequest | null,
): Promise<HedgedFetchResult> {
  if (!hedge) return { json: await typedFetch(g, url, headers, body, timeoutMs, maxRetries, signal) };

  const start = Date.now();
  const deadline = start + chainBudgetMs(timeoutMs, maxRetries);
  const orig = linked(signal);
  const origP = settle(typedFetch(g, url, headers, body, timeoutMs, maxRetries, orig.ctl.signal));

  let timer: ReturnType<typeof setTimeout> | undefined;
  const fired = await Promise.race([
    origP.then(() => false),
    new Promise<boolean>((res) => { timer = setTimeout(() => res(true), Math.max(0, hedge.policy.afterMs)); }),
  ]);
  clearTimeout(timer);

  const unwrap = (s: Settled): unknown => {
    if (s.ok) return s.json;
    throw s.err;
  };
  const remaining = deadline - Date.now();
  if (!fired || signal?.aborted || remaining < HEDGE_MIN_REMAINING_MS || inflight >= hedge.policy.maxInflight || !hedge.breakerClosed()) {
    try { return { json: unwrap(await origP) }; } finally { orig.unlink(); }
  }

  // ── fire the ONE hedge: same url / headers / body object, single attempt, timeout = what is left of the shared deadline ──
  const firedAfterMs = Date.now() - start;
  inflight++;
  const hc = linked(signal);
  const hedgeP = settle(typedFetch(g, url, headers, body, Math.max(1, remaining), 0, hc.ctl.signal))
    .finally(() => { inflight--; });

  type Tagged = { who: "original" | "hedge"; s: Settled };
  const oT: Promise<Tagged> = origP.then((s) => ({ who: "original", s }));
  const hT: Promise<Tagged> = hedgeP.then((s) => ({ who: "hedge", s }));
  try {
    let first = await Promise.race([oT, hT]);
    let other: Tagged | null = null;
    if (!first.s.ok) {
      other = await (first.who === "original" ? hT : oT);
      if (other.s.ok) [first, other] = [other, first];
    }
    if (first.s.ok) {
      const loser = first.who === "original" ? "hedge" : "original";
      if (!other) {
        // the loser is still in flight: abort it (not a failure, circuit untouched)
        (loser === "hedge" ? hc : orig).ctl.abort();
        hedge.onLoserAborted?.(loser);
      }
      return { json: first.s.json, hedge: { hedged: true, winner: first.who, firedAfterMs } };
    }
    // both failed: the original chain's error, exactly as without hedging (CallerAborted when the caller cancelled)
    const o = first.who === "original" ? first : other!;
    const err = (o.s as { err: unknown }).err;
    const info: HedgeInfo = { hedged: true, winner: "none", firedAfterMs };
    if (err instanceof CallerAborted) throw Object.assign(new CallerAborted(true), { hedge: info });
    throw Object.assign(err as object, { hedge: info });
  } finally {
    orig.unlink();
    hc.unlink();
  }
}
