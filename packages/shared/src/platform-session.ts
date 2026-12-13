// Platform sign-in client for the domain UIs (ADR-006 Phase 1, decisions D-P1-2 and D-P1-3).
//
// A domain UI never signs anyone in. Its API accepts only the platform access token (cookie pp_at_<audience>, set by
// platform-api). On a 401 from the domain API:
//   TOKEN_EXPIRED                               -> POST <platform-api>/api/v1/platform/auth/token {audience} once
//                                                  (credentials 'include'), then retry the request once; a second 401
//                                                  sends the browser to platform sign-in.
//   TOKEN_MISSING | TOKEN_INVALID | TOKEN_AUDIENCE | TOKEN_TYPE
//                                               -> <platform-web>/login?return_to=<current url>&audience=<audience>
// Framework-free: no React, no i18n. The token itself never reaches JavaScript (HttpOnly cookie).
// Every request sent from here carries a fresh W3C `traceparent` unless the caller set one (ADR-006 D-P7-3): one trace
// per user action, continued by the edge.

import { withTraceparent } from "./traceparent";

export const PLATFORM_TOKEN_PATH = "/api/v1/platform/auth/token";
export const PLATFORM_LOGOUT_PATH = "/api/v1/platform/auth/logout";
export const PLATFORM_LOGIN_PATH = "/login";
export const RETURN_TO_PARAM = "return_to";
export const AUDIENCE_PARAM = "audience";

/** 401 codes of the shared domain verifier that mean "sign in again" (TOKEN_EXPIRED is refreshed first). */
export const SIGN_IN_AGAIN_CODES: readonly string[] = ["TOKEN_MISSING", "TOKEN_INVALID", "TOKEN_AUDIENCE", "TOKEN_TYPE"];

export interface PlatformSessionConfig {
  /** Service id of this app (dopams | forensic | social-media | kavach). */
  audience: string;
  /** platform-web origin (no trailing slash needed); "" when same-origin. */
  platformWebUrl: string;
  /** platform-api base URL; "" when same-origin. */
  platformApiUrl: string;
  fetchImpl?: typeof fetch;
  navigate?: (url: string) => void;
  currentUrl?: () => string;
}

/** ok: a fresh cookie was set; unauthenticated: no platform session (401); refused: 403/400/5xx; network: no answer. */
export type RefreshOutcome = "ok" | "unauthenticated" | "refused" | "network";

const trimSlash = (value: string): string => value.replace(/\/+$/, "");

function fetchOf(cfg: PlatformSessionConfig): typeof fetch {
  return cfg.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
}

function currentUrlOf(cfg: PlatformSessionConfig): string {
  if (cfg.currentUrl) return cfg.currentUrl();
  try {
    return window.location.href;
  } catch {
    return "";
  }
}

function navigateTo(cfg: PlatformSessionConfig, url: string): void {
  if (cfg.navigate) {
    cfg.navigate(url);
    return;
  }
  try {
    window.location.assign(url);
  } catch {
    // no window (non-browser): nothing to navigate
  }
}

/** `<platform-web>/login?return_to=<current url>&audience=<audience>`. */
export function loginRedirectUrl(cfg: PlatformSessionConfig): string {
  const params = new URLSearchParams();
  params.set(RETURN_TO_PARAM, currentUrlOf(cfg));
  params.set(AUDIENCE_PARAM, cfg.audience);
  return `${trimSlash(cfg.platformWebUrl)}${PLATFORM_LOGIN_PATH}?${params.toString()}`;
}

/** Sends the browser to platform sign-in, coming back to the current URL. */
export function redirectToPlatformLogin(cfg: PlatformSessionConfig): void {
  navigateTo(cfg, loginRedirectUrl(cfg));
}

/** The error code of a JSON error body: {error:{code}} (shared verifier) or {error:"CODE"}; null otherwise. */
export async function readErrorCode(res: Response): Promise<string | null> {
  try {
    const body = (await res.clone().json()) as { error?: unknown; code?: unknown };
    const err = body?.error;
    if (typeof err === "string") return err;
    if (err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string") {
      return (err as { code: string }).code;
    }
    return typeof body?.code === "string" ? body.code : null;
  } catch {
    return null;
  }
}

const inflightRefresh = new Map<string, Promise<RefreshOutcome>>();

/**
 * POST <platform-api>/api/v1/platform/auth/token {audience} with the platform session cookie. Concurrent callers
 * for the same audience share one request.
 */
export function refreshAccessToken(cfg: PlatformSessionConfig): Promise<RefreshOutcome> {
  const key = `${trimSlash(cfg.platformApiUrl)}|${cfg.audience}`;
  const pending = inflightRefresh.get(key);
  if (pending) return pending;
  const run = (async (): Promise<RefreshOutcome> => {
    let res: Response;
    try {
      const url = `${trimSlash(cfg.platformApiUrl)}${PLATFORM_TOKEN_PATH}`;
      res = await fetchOf(cfg)(url, withTraceparent(url, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ audience: cfg.audience }),
      }));
    } catch {
      return "network";
    }
    if (res.ok) return "ok";
    return res.status === 401 ? "unauthenticated" : "refused";
  })().finally(() => inflightRefresh.delete(key));
  inflightRefresh.set(key, run);
  return run;
}

/**
 * fetch with the D-P1-3 behaviour: TOKEN_EXPIRED -> one refresh, one retry; a second 401 or any sign-in-again code
 * -> platform sign-in. The original (or retried) response is always returned to the caller. A request without a
 * `traceparent` gets a fresh one (the retry keeps it: same action, same trace).
 */
export function createPlatformFetch(cfg: PlatformSessionConfig): typeof fetch {
  const doFetch = fetchOf(cfg);
  return async (input: RequestInfo | URL, callerInit?: RequestInit): Promise<Response> => {
    const replay = typeof Request !== "undefined" && input instanceof Request ? input.clone() : input;
    const init = withTraceparent(input, callerInit);
    const res = await doFetch(input, init);
    if (res.status !== 401) return res;
    const code = await readErrorCode(res);
    if (code === "TOKEN_EXPIRED") {
      const outcome = await refreshAccessToken(cfg);
      if (outcome === "ok") {
        const retried = await doFetch(replay, init);
        if (retried.status === 401) redirectToPlatformLogin(cfg);
        return retried;
      }
      if (outcome === "unauthenticated") redirectToPlatformLogin(cfg);
      return res;
    }
    if (code !== null && SIGN_IN_AGAIN_CODES.includes(code)) redirectToPlatformLogin(cfg);
    return res;
  };
}

/**
 * Routes every global fetch() to this app's API through createPlatformFetch, so existing call sites get the refresh
 * behaviour unchanged. `isAppApi` selects the requests (default: same origin, path under /api/ and not the platform's
 * own /api/v1/platform/ paths). Returns a function that restores the original fetch.
 */
export function installPlatformFetch(
  cfg: PlatformSessionConfig,
  isAppApi: (url: URL) => boolean = defaultIsAppApi,
): () => void {
  const original = globalThis.fetch;
  const wrapped = createPlatformFetch({ ...cfg, fetchImpl: cfg.fetchImpl ?? original });
  const patched: typeof fetch = (input, init) => {
    let url: URL | null = null;
    try {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      url = new URL(raw, globalThis.location?.href ?? "http://localhost/");
    } catch {
      url = null;
    }
    return url && isAppApi(url) ? wrapped(input, init) : original(input, init);
  };
  globalThis.fetch = patched;
  return () => {
    if (globalThis.fetch === patched) globalThis.fetch = original;
  };
}

function defaultIsAppApi(url: URL): boolean {
  let origin: string | null = null;
  try {
    origin = globalThis.location?.origin ?? null;
  } catch {
    origin = null;
  }
  return url.origin === origin && url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/v1/platform/");
}

/** POST <platform-api>/api/v1/platform/auth/logout (revokes the platform session, clears pp_at_*), then platform home. */
export async function platformLogout(cfg: PlatformSessionConfig): Promise<void> {
  try {
    const url = `${trimSlash(cfg.platformApiUrl)}${PLATFORM_LOGOUT_PATH}`;
    await fetchOf(cfg)(url, withTraceparent(url, {
      method: "POST",
      credentials: "include",
      headers: { accept: "application/json" },
    }));
  } catch {
    // the platform is unreachable: leave anyway; the access cookie expires within 300 s
  }
  navigateTo(cfg, `${trimSlash(cfg.platformWebUrl)}/`);
}
