// INT-ANALYTICS client (LLD FR-010 §2, §5, §11; integration-map INT-ANALYTICS v4; auth-matrix AUTH-AN-001..005,
// SR-SERVICE-SCOPE; TS-AN-AUTH-01). kavach-api is the only caller of services/analytics.
//
// - Authentication: `Authorization: Bearer <ANALYTICS_SERVICE_TOKEN>` on every call (≥ 32 chars, checked here).
// - Scope (SR-SERVICE-SCOPE): every path sent (areaPath / districtPath / nodePath) comes from a caller whose scope was
//   verified server-side — an officer's session scope (after SR-NODE-DESC) or the worker scheduler at state level. A path
//   outside the officer's scope is refused with OUT_OF_SCOPE BEFORE any HTTP call; a call without a path (state-level
//   trends / anomalies) needs a caller whose scope covers `ap`. The body carries actingUserId + scopePaths (audit context).
// - Failures: connect error, timeout, 5xx or an auth failure at analytics → ANALYTICS_UNAVAILABLE (503, reason
//   UPSTREAM_DOWN); analytics' own 503 NO_APPROVED_MODEL is passed through with that reason; analytics' 400 → VALIDATION_ERROR.
// - Timeouts: 10 000 ms default, 5 000 ms for evaluation start; the worker passes 600 000 ms for state-level AN-002/AN-004.
// No token, person reference or response body is logged by this module.
// - Tracing (ADR-006 D-P7-1): calls go through api-core tracedFetch (traceparent + X-Correlation-Id = request.id).
// - Caller identity (ADR-006 D-P7-5): with INTERNAL_CALLER_AUTH=required, X-Serverless-Authorization carries kavach-api's
//   Google ID token (../auth/internal-fetch).
import type { IdTokenProvider } from "@puda/api-core";
import { correlatedTracedFetch, createInternalFetch } from "../auth/internal-fetch";

export const ANALYTICS_DEFAULT_TIMEOUT_MS = 10_000;
export const ANALYTICS_EVALUATION_START_TIMEOUT_MS = 5_000;
const NODE_PATH_RE = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;

export type AnalyticsCaller =
  /** officer: scopePaths are the verified session scope (never taken from the request body) */
  | { kind: "officer"; userId: string; scopePaths: string[] }
  /** worker scheduler at state level (SR-SERVICE-SCOPE), e.g. "system:risk-scoring" */
  | { kind: "system"; actor: `system:${string}` };

/** EVALUATION_RUN_IN_PROGRESS / NOT_FOUND: AN-006 answers (LLD FR-013 §5.4, A-3), passed through by the evaluation start. */
export type AnalyticsErrorCode = "ANALYTICS_UNAVAILABLE" | "OUT_OF_SCOPE" | "VALIDATION_ERROR" | "EVALUATION_RUN_IN_PROGRESS" | "NOT_FOUND";

export class AnalyticsError extends Error {
  constructor(
    public readonly code: AnalyticsErrorCode,
    public readonly statusCode: number,
    message: string,
    public readonly reason?: "UPSTREAM_DOWN" | "NO_APPROVED_MODEL",
  ) {
    super(message);
    this.name = "AnalyticsError";
  }
}

export interface ContributionSet {
  baseline: number;
  features: Record<string, number>;
}
export interface RiskScore {
  personRef: string;
  nodePath: string;
  score: number;
  contributions: ContributionSet;
}
export interface RiskScoreResponse {
  modelVersionId: string;
  /** additive (LLD FR-010 A-7 threshold; modelName/version for the RISK_FLAG modelRef) */
  modelName?: string;
  version?: string;
  threshold: number;
  scores: RiskScore[];
}
export interface HotspotRequest {
  areaPath: string;
  windowFrom: string;
  windowTo: string;
  method: "DBSCAN" | "KMEANS" | "KDE";
  crimeHead?: string;
  params?: { eps_m?: number; min_pts?: number; k_div?: number; bandwidth_m?: number };
}
/** AN-005 answer (api.openapi analyticsComputeRecommendations 200; LLD FR-014 A-1 stations). */
export interface RecommendationsAnswer {
  modelVersionId: string;
  areas: Array<{ rankNo: number; psCd: string; cellGeom: unknown; predictedRisk: number; beatOfficers: number; vehicles: number; reasons: unknown[] }>;
  stations: Array<{ psCd: string; beatOfficers: number; vehicles: number; isSynthetic: boolean }>;
}
export interface CallOptions {
  timeoutMs?: number;
}

export interface AnalyticsClientOptions {
  baseUrl: string;
  serviceToken: string;
  fetchImpl?: typeof fetch;
  /** D-P7-5: ID token source for X-Serverless-Authorization (default: metadata server); tests inject a double. */
  idTokenProvider?: IdTokenProvider;
  /** D-P7-5: INTERNAL_CALLER_AUTH source (default process.env). */
  env?: NodeJS.ProcessEnv;
}

function within(path: string, scopes: readonly string[]): boolean {
  return scopes.some((s) => path === s || path.startsWith(`${s}.`));
}

function context(caller: AnalyticsCaller, path: string | null): { actingUserId: string; scopePaths: string[] } {
  if (path !== null && !NODE_PATH_RE.test(path)) throw new AnalyticsError("VALIDATION_ERROR", 400, "invalid node path");
  if (caller.kind === "system") {
    if (!/^system:[a-z0-9-]+$/.test(caller.actor)) throw new AnalyticsError("VALIDATION_ERROR", 400, "invalid system actor");
    return { actingUserId: caller.actor, scopePaths: ["ap"] };
  }
  const scopes = (caller.scopePaths ?? []).filter((s) => NODE_PATH_RE.test(s));
  const target = path ?? "ap";
  if (scopes.length === 0 || !within(target, scopes)) {
    throw new AnalyticsError("OUT_OF_SCOPE", 403, "the requested area is outside the caller's scope");
  }
  return { actingUserId: caller.userId, scopePaths: scopes };
}

export function createAnalyticsClient(opts: AnalyticsClientOptions) {
  const base = opts.baseUrl.replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) throw new Error("ANALYTICS_URL must be an http(s) URL");
  if (typeof opts.serviceToken !== "string" || opts.serviceToken.length < 32) {
    throw new Error("ANALYTICS_SERVICE_TOKEN must be at least 32 characters");
  }
  // D-P7-5: plus kavach-api's Google ID token in X-Serverless-Authorization when INTERNAL_CALLER_AUTH=required (the
  // analytics service token stays in Authorization).
  const doFetch = createInternalFetch({ fetchImpl: opts.fetchImpl ?? correlatedTracedFetch, idTokenProvider: opts.idTokenProvider, env: opts.env });

  async function call<T>(method: "GET" | "POST", path: string, body: object | null, timeoutMs: number): Promise<T> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${opts.serviceToken}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: ac.signal,
      });
    } catch {
      throw new AnalyticsError("ANALYTICS_UNAVAILABLE", 503, "analytics service unreachable or timed out", "UPSTREAM_DOWN");
    } finally {
      clearTimeout(timer);
    }
    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    if (res.ok) return payload as T;
    const p = (payload ?? {}) as { error?: string; reason?: string };
    if (res.status === 503 && p.error === "ANALYTICS_UNAVAILABLE" && p.reason === "NO_APPROVED_MODEL") {
      throw new AnalyticsError("ANALYTICS_UNAVAILABLE", 503, "no approved model version", "NO_APPROVED_MODEL");
    }
    if (res.status === 400 && p.error === "VALIDATION_ERROR") {
      throw new AnalyticsError("VALIDATION_ERROR", 400, "analytics rejected the request");
    }
    if (res.status === 409 && p.error === "EVALUATION_RUN_IN_PROGRESS") {
      throw new AnalyticsError("EVALUATION_RUN_IN_PROGRESS", 409, "an evaluation run is already in progress");
    }
    if (res.status === 404 && p.error === "NOT_FOUND") throw new AnalyticsError("NOT_FOUND", 404, "not found at analytics");
    throw new AnalyticsError("ANALYTICS_UNAVAILABLE", 503, `analytics answered ${res.status}`, "UPSTREAM_DOWN");
  }

  return {
    /** AN-001 */
    async computeHotspots(caller: AnalyticsCaller, req: HotspotRequest, o: CallOptions = {}) {
      return call<{ modelVersionId: string; resultIds: string[]; computedAt: string }>(
        "POST", "/v1/hotspots/compute", { ...req, ...context(caller, req.areaPath) }, o.timeoutMs ?? ANALYTICS_DEFAULT_TIMEOUT_MS);
    },
    /** AN-002 (no districtPath = state level: caller scope must cover `ap`) */
    async computeTrends(caller: AnalyticsCaller, req: { districtPath?: string; crimeHead?: string } = {}, o: CallOptions = {}) {
      return call<{ modelVersionId: string; series: number; computedAt: string }>(
        "POST", "/v1/trends/compute", { ...req, ...context(caller, req.districtPath ?? null) }, o.timeoutMs ?? ANALYTICS_DEFAULT_TIMEOUT_MS);
    },
    /** AN-003 (state level) */
    async computeAnomalies(caller: AnalyticsCaller, req: { weekStart?: string } = {}, o: CallOptions = {}) {
      return call<{ modelVersionId: string; flagged: number }>(
        "POST", "/v1/anomalies/compute", { ...req, ...context(caller, null) }, o.timeoutMs ?? ANALYTICS_DEFAULT_TIMEOUT_MS);
    },
    /** AN-004 — person-level, sensitive: called only by the risk-scoring worker job, which audits every call */
    async riskScore(caller: AnalyticsCaller, req: { nodePath: string }, o: CallOptions = {}) {
      return call<RiskScoreResponse>("POST", "/v1/risk/score", { ...req, ...context(caller, req.nodePath) },
        o.timeoutMs ?? ANALYTICS_DEFAULT_TIMEOUT_MS);
    },
    /**
     * AN-005 (LLD FR-014 §4, §5.1 step 5): patrol priority areas + allocation for a district and IST shift. The district
     * must lie inside the officer's verified scope (OUT_OF_SCOPE before any call) or the caller is the scheduler at state
     * level. The answer is untrusted: kavach-api re-checks it (recommendations/payload.ts checkAnswer).
     */
    async computeRecommendations(caller: AnalyticsCaller, req: { districtPath: string; shiftDate: string; shift: "MORNING" | "EVENING" | "NIGHT"; topN: number }, o: CallOptions = {}) {
      return call<RecommendationsAnswer>("POST", "/v1/recommendations/compute", { ...req, ...context(caller, req.districtPath) },
        o.timeoutMs ?? ANALYTICS_DEFAULT_TIMEOUT_MS);
    },
    /** AN-006 (FR-013) */
    async startEvaluation(caller: AnalyticsCaller, req: { evalRunId: string; modelVersionId: string; evalSetId: string; triggeredBy: string }, o: CallOptions = {}) {
      return call<{ evalRunId: string }>("POST", "/v1/evaluations", { ...req, ...context(caller, null) },
        o.timeoutMs ?? ANALYTICS_EVALUATION_START_TIMEOUT_MS);
    },
    /** AN-007 (FR-013) */
    async getEvaluation(evalRunId: string, o: CallOptions = {}) {
      if (!/^[0-9a-f-]{36}$/i.test(evalRunId)) throw new AnalyticsError("VALIDATION_ERROR", 400, "invalid evalRunId");
      return call<Record<string, unknown>>("GET", `/v1/evaluations/${evalRunId}`, null, o.timeoutMs ?? ANALYTICS_DEFAULT_TIMEOUT_MS);
    },
    /** AN-008 (public) */
    async health(o: CallOptions = {}): Promise<boolean> {
      try {
        const r = await call<{ status?: string }>("GET", "/health", null, o.timeoutMs ?? ANALYTICS_DEFAULT_TIMEOUT_MS);
        return r?.status === "ok";
      } catch {
        return false;
      }
    },
  };
}

export type AnalyticsClient = ReturnType<typeof createAnalyticsClient>;

/** ANALYTICS_URL + ANALYTICS_SERVICE_TOKEN (env-contract); null when either is absent. */
export function analyticsClientFromEnv(env: NodeJS.ProcessEnv = process.env): AnalyticsClient | null {
  const url = env.ANALYTICS_URL;
  const token = env.ANALYTICS_SERVICE_TOKEN;
  if (!url || !token) return null;
  return createAnalyticsClient({ baseUrl: url, serviceToken: token });
}
