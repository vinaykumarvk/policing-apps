// SCR-012 data (LLD FR-013 §6.1, §8; API-KAV-EVAL-001..006). Same-origin /api/kavach (D-P2-5), cookie session only.
// Start/cancel are admin-only on the server (auth-matrix); the UI hides them for other roles but the server decides.
// Offline cache (CLAUDE.md §15): the per-user sessionStorage helpers of api/signoff.ts.
import { API_BASE, ApiError, NetworkError } from "../auth/session";

export type ModelStatus = "CANDIDATE" | "APPROVED" | "REJECTED" | "RETIRED";
export type RunStatus = "RUNNING" | "COMPLETED" | "FAILED" | "ABORTED";
export type ModelType = "CLASSIFIER" | "CLUSTERING" | "FORECAST" | "ANOMALY" | "LLM_ROUTE";

export interface Metric {
  metric: string;
  seriesKey?: string;
  value: number;
  baselineValue?: number | null;
  threshold?: number | null;
  passed?: boolean | null;
  label: "synthetic";
}

export interface FairnessRow {
  groupDimension: "DISTRICT" | "GENDER";
  groupValue: string;
  metric: string;
  value: number;
  support: number;
}

export interface EvaluationRun {
  evalRunId: string;
  modelVersionId: string;
  evalSetId: string;
  evalSetVersion?: string;
  evalSetSha256?: string;
  /** optional: the set's split rule when the server includes it */
  evalSetSplitRule?: string | null;
  datasetProvenance: "synthetic" | "public";
  status: RunStatus;
  passed?: boolean | null;
  metrics?: Metric[];
  fairness?: FairnessRow[];
  uatReportUri?: string | null;
  triggeredBy: string;
  startedAt: string;
  finishedAt?: string | null;
}

export interface ModelVersion {
  modelVersionId: string;
  modelName: string;
  version: string;
  modelType: ModelType;
  status: ModelStatus;
  trainingDataSha256?: string | null;
  latestRun?: EvaluationRun | null;
  createdAt: string;
}

/** ENV-API-CORE error with the optional `details` (EVALUATION_RUN_IN_PROGRESS carries details.evalRunId). */
export class EvaluationApiError extends ApiError {
  readonly details: Record<string, unknown> | null;
  constructor(status: number, code: string, requestId: string | undefined, details: Record<string, unknown> | null) {
    super(status, code, requestId);
    this.details = details;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      credentials: "same-origin",
      headers: { accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}) },
    });
  } catch {
    throw new NetworkError();
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  if (!res.ok) {
    const code = typeof body.error === "string" ? body.error : "INTERNAL_ERROR";
    const details = body.details && typeof body.details === "object" ? (body.details as Record<string, unknown>) : null;
    throw new EvaluationApiError(res.status, code, typeof body.requestId === "string" ? body.requestId : undefined, details);
  }
  return body as T;
}

export function fetchModelVersions(): Promise<{ items: ModelVersion[] }> {
  return request<{ items: ModelVersion[] }>("/v1/evaluation/models");
}

export function fetchRun(evalRunId: string): Promise<EvaluationRun> {
  return request<EvaluationRun>(`/v1/evaluation/runs/${encodeURIComponent(evalRunId)}`);
}

export function startRun(modelVersionId: string): Promise<EvaluationRun> {
  return request<EvaluationRun>("/v1/evaluation/runs", { method: "POST", body: JSON.stringify({ modelVersionId }) });
}

export function cancelRun(evalRunId: string): Promise<EvaluationRun> {
  return request<EvaluationRun>(`/v1/evaluation/runs/${encodeURIComponent(evalRunId)}/cancel`, { method: "POST" });
}

/** Same-origin report URL (the server's uatReportUri is /api/v1/…; the UI reaches the API under its base path). */
export function reportUrl(evalRunId: string): string {
  return `${API_BASE}/v1/evaluation/runs/${encodeURIComponent(evalRunId)}/report`;
}

export { readCached, writeCached } from "./signoff";
