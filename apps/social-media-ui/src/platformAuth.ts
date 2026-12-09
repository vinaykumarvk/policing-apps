// Platform-only sign-in for this app (ADR-006 Phase 1, D-P1-2 / D-P1-3). The app has no login screen: a missing or
// unusable access token sends the browser to platform-web, an expired one is refreshed once through platform-api.
import {
  createPlatformFetch,
  installPlatformFetch,
  platformLogout,
  type PlatformSessionConfig,
} from "@puda/shared/platform-session";
import { apiBaseUrl } from "./types";

/** This app's service id (the token audience, cookie pp_at_social-media). */
export const PLATFORM_AUDIENCE = "social-media";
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

/** Platform logout (revokes the platform session for every app), then platform home. */
export function signOutOfPlatform(): Promise<void> {
  return platformLogout(platformSession);
}
