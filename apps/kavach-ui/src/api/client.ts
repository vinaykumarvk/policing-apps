// Shared same-origin JSON client for the FR-011 screens (LLD FR-011 §10 "Common"): cookie session only, non-2xx →
// ApiError {status, code} (code from the ENV-API-CORE `error` field, `reason` kept), fetch rejection → NetworkError
// (worded differently from server errors, CLAUDE.md §15). Offline cache: sessionStorage per user (the same
// `kavach_cache:` prefix the sign-off cache uses, so sign-out clears it), failures ignored.
import { API_BASE, ApiError, NetworkError } from "../auth/session";

export class KavachApiError extends ApiError {
  readonly reason: string | null;
  readonly retryAfterSeconds: number | null;
  /** ENV-API-CORE `details` object when the server sent one (e.g. CONFLICT details.recommendationId, FR-014) */
  readonly details: Record<string, unknown> | null;
  constructor(
    status: number,
    code: string,
    requestId: string | undefined,
    reason: string | null,
    retryAfterSeconds: number | null,
    details: Record<string, unknown> | null = null,
  ) {
    super(status, code, requestId);
    this.reason = reason;
    this.retryAfterSeconds = retryAfterSeconds;
    this.details = details;
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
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
  let parsed = true;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = {};
    parsed = false;
  }
  // a 2xx that is not a JSON object (e.g. an HTML fallback page) is a server error, never data
  if (res.ok && (!parsed || body === null || typeof body !== "object")) throw new KavachApiError(502, "INTERNAL_ERROR", undefined, null, null);
  if (!res.ok) {
    const code = typeof body.error === "string" ? body.error : "INTERNAL_ERROR";
    const ra = Number(res.headers.get("retry-after"));
    throw new KavachApiError(
      res.status,
      code,
      typeof body.requestId === "string" ? body.requestId : undefined,
      typeof body.reason === "string" ? body.reason : null,
      Number.isFinite(ra) && ra > 0 ? ra : null,
      body.details && typeof body.details === "object" && !Array.isArray(body.details) ? (body.details as Record<string, unknown>) : null,
    );
  }
  return body as T;
}

/** URLSearchParams from an object, skipping undefined / null / "" values. */
export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

const PREFIX = "kavach_cache:";

export function writeCached<T>(user: string, key: string, data: T): void {
  try {
    window.sessionStorage.setItem(`${PREFIX}${user}:${key}`, JSON.stringify({ at: Date.now(), data }));
  } catch {
    /* storage unavailable or full */
  }
}

export function readCached<T>(user: string, key: string): { at: number; data: T } | null {
  try {
    const raw = window.sessionStorage.getItem(`${PREFIX}${user}:${key}`);
    if (!raw) return null;
    const v = JSON.parse(raw) as { at: number; data: T };
    return typeof v?.at === "number" ? v : null;
  } catch {
    return null;
  }
}

/** Common provenance of every map / dashboard / trend response (BR-G1). */
export interface Provenance {
  datasetProvenance: "synthetic" | "public";
  modelVersionId?: string | null;
  computedAt?: string | null;
  stale?: boolean;
}
