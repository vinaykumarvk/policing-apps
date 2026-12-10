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

/** platform-web and platform-api share the edge's origin with this UI (D-P2-5): "" = same origin. */
export const platformSession: PlatformSessionConfig = {
  audience: PLATFORM_AUDIENCE,
  platformWebUrl: "",
  platformApiUrl: "",
};

/** Requests to this app's own API: same origin as apiBaseUrl, path under apiBaseUrl (/api/social-media/, D-P2-5). */
export function isAppApi(url: URL): boolean {
  let base: URL;
  try {
    base = new URL(`${apiBaseUrl.replace(/\/+$/, "")}/`, window.location.href);
  } catch {
    return false;
  }
  return url.origin === base.origin && url.pathname.startsWith(base.pathname);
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
