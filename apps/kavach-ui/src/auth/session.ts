// kavach-ui session (ADR-006 Phase 1, D-P1-2 / D-P1-3; LLD FR-015 WP-4 "kavach-ui has no direct login", AM-P05-M2).
// The platform access token lives only in the HttpOnly pp_at_kavach cookie set by platform-api; this module never sees,
// stores, logs or forwards a token. kavach-ui sits on the platform's origin (/kavach/), so platform-web is "/" and
// platform-api answers on the same origin under /api/v1/platform/.
// Every API call goes through the platform fetch (installKavachFetch, main.tsx): a 401 TOKEN_EXPIRED is refreshed once (POST
// /api/v1/platform/auth/token {audience: "kavach"}) and the request retried once; TOKEN_MISSING (or a second expiry)
// sends the browser to the platform's /login with return_to = the current URL. A 401 that still reaches a screen ends
// the session in the UI (full-page notice + "Return to the platform"), never a login form.
import {
  createPlatformFetch,
  installPlatformFetch,
  platformLogout,
  type PlatformSessionConfig,
} from "../../../../packages/shared/src/platform-session";

/**
 * Same-origin API base `/api/kavach` (ADR-006 D-P2-5): the edge forwards /api/kavach/* to kavach-api's /api/*, where
 * the pp_at_kavach cookie (Path=/api/kavach/) is sent. The old `/kavach/api` edge alias is retired (404).
 */
export const API_BASE = "/api/kavach";
/** The platform shell (same origin, `/`). */
export const PLATFORM_HOME = "/";
/** This app's service id (the token audience, cookie pp_at_kavach). */
export const PLATFORM_AUDIENCE = "kavach";

/** platform-web and platform-api share the edge's origin with this UI: "" = same origin (D-P2-5). */
export const platformSession: PlatformSessionConfig = {
  audience: PLATFORM_AUDIENCE,
  platformWebUrl: "",
  platformApiUrl: "",
};

export interface PostingClaim {
  path: string;
  rank: string | null;
  rank_level: number | null;
  designation: string | null;
  additionalCharge?: boolean;
}

/** Contract SessionUser (API-KAV-AUTH-002). */
export interface SessionUser {
  userId: string;
  username: string;
  displayName?: string;
  roles: string[];
  postings: PostingClaim[];
  scopePaths: string[];
  language?: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  constructor(status: number, code: string, requestId?: string) {
    super(code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (requestId) this.requestId = requestId;
  }
}

/** Network failure (no response) — worded differently from server errors (CLAUDE.md §15). */
export class NetworkError extends Error {
  constructor() {
    super("NETWORK_ERROR");
    this.name = "NetworkError";
  }
}

/** A 401 from any KAVACH API (TOKEN_MISSING, TOKEN_EXPIRED after the one refresh, TOKEN_INVALID, ...) ends the session. */
export function isSessionEnded(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

/** The fetch every KAVACH API call uses (overrides are for tests). */
export function kavachFetch(overrides: Partial<PlatformSessionConfig> = {}): typeof fetch {
  return createPlatformFetch({ ...platformSession, ...overrides });
}

/** Requests to the KAVACH API (same origin, under API_BASE). */
export function isKavachApi(url: URL): boolean {
  try {
    return url.origin === window.location.origin && url.pathname.startsWith(`${API_BASE}/`);
  } catch {
    return false;
  }
}

/** Called once at startup: every fetch() to the KAVACH API (session, query, sign-off, ...) gets the refresh-once flow. */
export function installKavachFetch(): () => void {
  return installPlatformFetch(platformSession, isKavachApi);
}

/** Error code of a body {error: {code}} (shared verifier) or {error: "CODE"} (KAVACH contract errors). */
function errorCodeOf(body: Record<string, unknown>): string {
  const err = body.error;
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string") return (err as { code: string }).code;
  return "INTERNAL_ERROR";
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      credentials: "same-origin",
      headers: { accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers ?? {}) },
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
    throw new ApiError(res.status, errorCodeOf(body), typeof body.requestId === "string" ? body.requestId : undefined);
  }
  return body as T;
}

/** GET /api/v1/auth/me (API-KAV-AUTH-002) — the access cookie authenticates. */
export function fetchSession(): Promise<SessionUser> {
  return request<SessionUser>("/v1/auth/me");
}

/** Platform logout (revokes the platform session and clears every pp_at_* cookie), then back to the platform. */
export async function signOut(): Promise<void> {
  // security review S6: the offline cache (other apps' AI outputs) never outlives the session on a shared terminal
  try {
    for (const k of Object.keys(window.sessionStorage)) if (k.startsWith("kavach_cache:")) window.sessionStorage.removeItem(k);
  } catch {
    /* storage unavailable */
  }
  await platformLogout(platformSession);
}
