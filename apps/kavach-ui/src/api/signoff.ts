// SCR-009 / SCR-010 data (LLD FR-012 §9.1; API-KAV-SIGN-001..003). Same-origin /api/kavach (D-P2-5), cookie session only.
// submitSignoff ALWAYS posts to /api/v1/signoff/queue/:app/:id/signoff and sends only {decision, basis,
// modifiedPayload?} — never signedAt, a rank, a designation or a node (AC-012-3; the server takes them from the
// verified session). Offline cache (CLAUDE.md §15): sessionStorage, per user, cleared with the tab; failures ignored.
import { API_BASE, ApiError, NetworkError } from "../auth/session";

export type AppId = "kavach" | "dopams" | "forensic" | "social-media";
export const APP_IDS: readonly AppId[] = ["kavach", "dopams", "forensic", "social-media"];
export type Decision = "CONCUR" | "MODIFY" | "REJECT";
export type OutputStatus = "PENDING_REVIEW" | "SIGNED_CONCUR" | "SIGNED_MODIFIED" | "REJECTED" | "EXPIRED" | "INFORMATIONAL";

export interface Signoff {
  signoffId: string;
  outputId: string;
  signerUserId: string;
  signerRank: string;
  signerRankLevel: number;
  signerDesignation: string;
  signerNodePath: string;
  decision: Decision;
  modifiedPayload?: Record<string, unknown> | null;
  basis: string;
  signedAt: string;
}

export interface AiOutput {
  outputId: string;
  app: AppId;
  outputType: string;
  subjectRef?: string | null;
  nodePath: string;
  payload: Record<string, unknown>;
  explanation: Record<string, unknown>;
  sources: unknown[];
  modelRef: string;
  requestedBy: string;
  status: OutputStatus;
  expiresAt?: string | null;
  createdAt: string;
  minRankLevel?: number;
  signoff?: Signoff | null;
}

export interface QueueSource {
  app: AppId;
  available: boolean;
  error?: string | null;
  nextCursor?: string | null;
}

export interface SignoffQueue {
  items: AiOutput[];
  sources: QueueSource[];
  nextCursor?: string | null;
}

export interface SignoffResult {
  signoff: Signoff;
  outputStatus: OutputStatus;
}

export interface SignoffBody {
  decision: Decision;
  basis: string;
  modifiedPayload?: Record<string, unknown>;
}

/** Error with the server's Retry-After (RATE_LIMITED, AI_SIGNOFF_WRITE_FAILED). */
export class SignoffApiError extends ApiError {
  readonly retryAfterSeconds: number | null;
  constructor(status: number, code: string, requestId: string | undefined, retryAfterSeconds: number | null) {
    super(status, code, requestId);
    this.retryAfterSeconds = retryAfterSeconds;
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
    const ra = Number(res.headers.get("retry-after"));
    throw new SignoffApiError(res.status, code, typeof body.requestId === "string" ? body.requestId : undefined, Number.isFinite(ra) && ra > 0 ? ra : null);
  }
  return body as T;
}

export interface QueueParams {
  app?: AppId;
  outputType?: string;
  nodePath?: string;
  cursor?: string | null;
  limit?: number;
}

export function fetchQueue(p: QueueParams = {}): Promise<SignoffQueue> {
  const q = new URLSearchParams();
  if (p.app) q.set("app", p.app);
  if (p.outputType) q.set("outputType", p.outputType);
  if (p.nodePath) q.set("nodePath", p.nodePath);
  if (p.cursor) q.set("cursor", p.cursor);
  q.set("limit", String(p.limit ?? 50));
  return request<SignoffQueue>(`/v1/signoff/queue?${q.toString()}`);
}

export function fetchItem(app: AppId, outputId: string): Promise<AiOutput> {
  return request<AiOutput>(`/v1/signoff/queue/${encodeURIComponent(app)}/${encodeURIComponent(outputId)}`);
}

export function submitSignoff(app: AppId, outputId: string, body: SignoffBody): Promise<SignoffResult> {
  const clean: SignoffBody = { decision: body.decision, basis: body.basis };
  if (body.decision === "MODIFY" && body.modifiedPayload) clean.modifiedPayload = body.modifiedPayload;
  return request<SignoffResult>(`/v1/signoff/queue/${encodeURIComponent(app)}/${encodeURIComponent(outputId)}/signoff`, {
    method: "POST",
    body: JSON.stringify(clean),
  });
}

// ── offline cache (writeCached / readCached) ──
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
