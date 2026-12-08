// Platform-only sign-in for this app (ADR-006 Phase 1, D-P1-2 / D-P1-3). The app has no login screen: a missing or
// unusable access token sends the browser to platform-web, an expired one is refreshed once through platform-api.
import {
  createPlatformFetch,
  installPlatformFetch,
  platformLogout,
  type PlatformSessionConfig,
} from "@puda/shared/platform-session";
import { apiBaseUrl } from "./types";

/** This app's service id (the token audience, cookie pp_at_forensic). */
export const PLATFORM_AUDIENCE = "forensic";
/** Local stack default for platform-web and platform-api (one origin behind the local proxy). */
export const DEFAULT_PLATFORM_URL = "http://localhost:8088";

export const platformSession: PlatformSessionConfig = {
  audience: PLATFORM_AUDIENCE,
  platformWebUrl: import.meta.env.VITE_PLATFORM_WEB_URL ?? DEFAULT_PLATFORM_URL,
  platformApiUrl: import.meta.env.VITE_PLATFORM_API_URL ?? DEFAULT_PLATFORM_URL,
};

/** Requests to this app's own API (same origin as apiBaseUrl, path under /api/). */
export function isAppApi(url: URL): boolean {
  let base: URL;
  try {
    base = new URL(apiBaseUrl || window.location.origin, window.location.href);
  } catch {
    return false;
  }
  return url.origin === base.origin && url.pathname.startsWith("/api/");
}

/** fetch with the refresh-once behaviour (overrides are for tests). */
export function appFetch(overrides: Partial<PlatformSessionConfig> = {}): typeof fetch {
  return createPlatformFetch({ ...platformSession, ...overrides });
}

/** Called once at startup: every existing fetch() to this app's API gets the refresh-once behaviour. */
export function installAppFetch(): () => void {
  return installPlatformFetch(platformSession, isAppApi);
}

// ── Report-publish step-up (D-P1-5): the forensic API wants a token carrying a fresh stepup_at ──

/** sessionStorage key of the hash route to restore after the platform round trip. */
export const RETURN_ROUTE_KEY = "forensic_return_route";
/** Only in-app hash routes are restored. */
const RETURN_ROUTE_RE = /^#\/[A-Za-z0-9/_-]{0,200}$/;

/** `<platform-web>/domains/forensic?stepup=report_publish`: the platform re-verifies TOTP, then launches back here. */
export function stepUpLaunchUrl(): string {
  return `${platformSession.platformWebUrl.replace(/\/+$/, "")}/domains/${PLATFORM_AUDIENCE}?stepup=report_publish`;
}

/**
 * Remembers the current route, then leaves for the platform step-up (TOTP re-verification; the platform then mints a
 * token with stepup_at). The user presses Publish again after returning; the mutation is never replayed.
 */
export function goToPlatformStepUp(): void {
  try {
    window.sessionStorage.setItem(RETURN_ROUTE_KEY, window.location.hash);
  } catch {
    // storage blocked: the user lands on the default route after the round trip
  }
  window.location.assign(stepUpLaunchUrl());
}

/** Reads and removes the remembered route; returns it only when it is an in-app hash route. */
export function takeReturnRoute(): string | null {
  try {
    const route = window.sessionStorage.getItem(RETURN_ROUTE_KEY);
    window.sessionStorage.removeItem(RETURN_ROUTE_KEY);
    return route && RETURN_ROUTE_RE.test(route) ? route : null;
  } catch {
    return null;
  }
}

/** Platform logout (revokes the platform session for every app), then platform home. */
export function signOutOfPlatform(): Promise<void> {
  return platformLogout(platformSession);
}
