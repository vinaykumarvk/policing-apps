// kavach-ui session (LLD FR-015 §2.3a/WP-4 "kavach-ui has no direct login", FR-008 §9.4 silent re-launch, AM-P05-M2).
// Cookie-only: kavach-api sets the httpOnly `kavach_session` cookie on the same origin (/kavach/api proxy); this module
// never sees, stores, logs or forwards a session token: the exchange answers `{ user }` only (contract amendment, review
// M-2). The silent re-launch is scheduled from the exchange time + the maximum session life (15 min, ADR-K9); only that
// number is kept in sessionStorage.
// A 401 from any API call ends the session in the UI: full-page notice + "Return to the platform", never a login form.
import { readSessionNumber, writeSession } from "./relaunch";

/** Sessions never outlive 15 min (FR-015 D-6 / ADR-K9); a shorter server value ends in the session-ended notice. */
export const MAX_SESSION_MS = 15 * 60_000;

/** Same-origin API base: `/kavach/api` behind the proxy (LLD FR-007 §3.3). */
export const API_BASE = `${import.meta.env.BASE_URL}api`;
/** The platform shell (same origin, `/`) and its KAVACH launch route (`/domains/kavach`, FR-008 §6). */
export const PLATFORM_HOME = "/";
export const PLATFORM_LAUNCH_URL = "/domains/kavach";
export const RETURN_ROUTE_KEY = "kavach_return_route";
export const SESSION_EXP_KEY = "kavach_session_exp";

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


/** A 401 from any KAVACH API (AUTHENTICATION_REQUIRED, INVALID_TOKEN, TOKEN_REVOKED, SESSION_INACTIVE) ends the session (SCR-001). */
export function isSessionEnded(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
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
    const code = typeof body.error === "string" ? body.error : "INTERNAL_ERROR";
    throw new ApiError(res.status, code, typeof body.requestId === "string" ? body.requestId : undefined);
  }
  return body as T;
}

/**
 * POST /api/v1/auth/platform-sso {token, delegationToken} (API-KAV-AUTH-001). The launch and delegation tokens leave
 * the browser exactly once, here; the session arrives as the httpOnly cookie.
 */
export async function exchangeSso(launchToken: string, delegationToken: string | null): Promise<SessionUser> {
  const startedAt = Date.now();
  const body = await request<{ user: SessionUser }>("/v1/auth/platform-sso", {
    method: "POST",
    body: JSON.stringify({ token: launchToken, delegationToken: delegationToken ?? "" }),
  });
  const expMs = startedAt + MAX_SESSION_MS;
  writeSession(SESSION_EXP_KEY, String(expMs));
  return body.user;
}

/** GET /api/v1/auth/me (API-KAV-AUTH-002) — the cookie authenticates. */
export function fetchSession(): Promise<SessionUser> {
  return request<SessionUser>("/v1/auth/me");
}

/** POST /api/v1/auth/logout (API-KAV-AUTH-003), then back to the platform. Errors still leave KAVACH. */
export async function signOut(): Promise<void> {
  try {
    await request("/v1/auth/logout", { method: "POST" });
  } catch {
    // the server session expires on its own (≤ 15 min); leave anyway
  }
  writeSession(SESSION_EXP_KEY, null);
  // security review S6: the offline cache (other apps' AI outputs) never outlives the session on a shared terminal
  try {
    for (const k of Object.keys(window.sessionStorage)) if (k.startsWith("kavach_cache:")) window.sessionStorage.removeItem(k);
  } catch {
    /* storage unavailable */
  }
  window.location.assign(PLATFORM_HOME);
}

/** Session expiry (epoch ms) from the last exchange in this tab, or null. */
export function sessionExpMs(): number | null {
  return readSessionNumber(SESSION_EXP_KEY);
}
