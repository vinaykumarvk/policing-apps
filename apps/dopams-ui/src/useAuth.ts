import { useState, useEffect, useCallback } from "react";
import { AuthState, apiBaseUrl } from "./types";
import { fetchAuthConfig, platformLaunchUrl, readSsoToken, scrubSsoToken } from "./sso";
import { readSessionNumber, scheduleRelaunch, takeReturnRoute, trackActivity, writeSession } from "./relaunch";

/** LLD FR-008 §9.4 (D-10): saved hash route across a silent re-launch, and the SSO session expiry (epoch ms). */
export const RETURN_ROUTE_KEY = "dopams_return_route";
export const SSO_SESSION_EXP_KEY = "dopams_sso_session_exp";

/**
 * Cookie-only session (AP KAVACH P12, amendment AM-P05-M2): the session JWT lives only in the HttpOnly, SameSite=Strict
 * cookie the API sets; the UI calls its API same-origin (/api proxy) and never stores or sends a bearer token. Only the
 * non-secret user profile is kept in localStorage for the shell. Keys written by earlier versions are purged.
 */
const STORAGE_USER = "dopams_auth_user";
const LEGACY_SESSION_KEYS = ["dopams_auth_token"];
/** Server sessions last at most 15 minutes (FR-015 D-6); used as the silent re-launch deadline. */
const SESSION_TTL_MS = 15 * 60_000;

function purgeLegacySessionKeys(): void {
  try {
    for (const k of LEGACY_SESSION_KEYS) localStorage.removeItem(k);
  } catch {
    // storage unavailable: nothing to purge
  }
}

function getStoredAuth(): AuthState | null {
  purgeLegacySessionKeys();
  try {
    const u = localStorage.getItem(STORAGE_USER);
    if (u) return { user: JSON.parse(u) };
  } catch {}
  return null;
}

export function useAuth() {
  const [auth, setAuth] = useState<AuthState | null>(getStoredAuth);
  const [ssoStatus, setSsoStatus] = useState<"exchanging" | "failed" | null>(() => {
    try {
      return readSsoToken() ? "exchanging" : null;
    } catch {
      return null;
    }
  });

  const [ssoErrorCode, setSsoErrorCode] = useState<string | null>(null);

  // Platform SSO: when launched from the policing platform with #sso=<token>, exchange the launch token for a local
  // DOPAMS session — the API answers { user } and sets the HttpOnly session cookie.
  useEffect(() => {
    const ssoToken = readSsoToken();
    if (!ssoToken) return;
    scrubSsoToken();
    fetch(`${apiBaseUrl}/api/v1/auth/platform-sso`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ token: ssoToken }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(typeof data.error === "string" ? data.error : "PLATFORM_SSO_TOKEN_INVALID");
        const newAuth: AuthState = { user: data.user };
        setAuth(newAuth);
        localStorage.setItem(STORAGE_USER, JSON.stringify(data.user));
        // D-10: only platform-launched sessions re-launch silently; direct-login (dev/test) sessions never do.
        writeSession(SSO_SESSION_EXP_KEY, String(Date.now() + SESSION_TTL_MS));
        const route = takeReturnRoute(RETURN_ROUTE_KEY);
        if (route) window.location.hash = route;
        setSsoStatus(null);
      })
      .catch((err) => {
        console.warn("Platform SSO failed:", err instanceof Error ? err.message : "unknown");
        setSsoErrorCode(err instanceof Error && /^[A-Z_]+$/.test(err.message) ? err.message : "PLATFORM_SSO_TOKEN_INVALID");
        setSsoStatus("failed");
      });
  }, []);

  const login = async (username: string, password: string) => {
    const res = await fetch(`${apiBaseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "Invalid credentials");
    // Development direct login (AUTH_DIRECT_LOGIN): the session is the cookie; any token in the body is ignored.
    const newAuth: AuthState = { user: data.user };
    setAuth(newAuth);
    localStorage.setItem(STORAGE_USER, JSON.stringify(data.user));
    return newAuth;
  };

  const logout = useCallback(() => {
    fetch(`${apiBaseUrl}/api/v1/auth/logout`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
    }).catch((err) => { console.warn("Logout request failed:", err instanceof Error ? err.message : "unknown"); });
    setAuth(null);
    writeSession(SSO_SESSION_EXP_KEY, null);
    localStorage.removeItem(STORAGE_USER);
    purgeLegacySessionKeys();
  }, []);

  /** Request options for the API: JSON + the session cookie (same-origin); never an Authorization header. */
  const authHeaders = useCallback((): RequestInit => {
    return { headers: { "Content-Type": "application/json" }, credentials: "include" };
  }, []);

  // Verify the cookie session on mount (not while an SSO exchange is in flight).
  useEffect(() => {
    if (ssoStatus === "exchanging" || !getStoredAuth()) return;
    fetch(`${apiBaseUrl}/api/v1/auth/me`, { credentials: "include" })
      .then((res) => {
        if (!res.ok) {
          setAuth(null);
          localStorage.removeItem(STORAGE_USER);
        }
      })
      .catch((err) => { console.warn("Session verify failed:", err instanceof Error ? err.message : "unknown"); });
  }, [ssoStatus]);

  // D-10 silent re-launch at exp − 60 s (visible tab, active in the last 15 min, online); 401s still end the session.
  useEffect(() => {
    if (!auth) return;
    const expMs = readSessionNumber(SSO_SESSION_EXP_KEY);
    if (expMs === null) return;
    let cancel: (() => void) | null = null;
    let stopped = false;
    const stopTracking = trackActivity();
    fetchAuthConfig()
      .then((config) => {
        if (!stopped) cancel = scheduleRelaunch(expMs, platformLaunchUrl(config.platformLoginUrl), RETURN_ROUTE_KEY);
      })
      .catch(() => {
        // no platform URL: the session simply ends; the next 401 shows the session-ended notice
      });
    return () => {
      stopped = true;
      cancel?.();
      stopTracking();
    };
  }, [auth]);

  const clearSsoStatus = useCallback(() => setSsoStatus(null), []);

  const roles: string[] = auth?.user.roles || [];

  return { auth, login, logout, authHeaders, roles, ssoStatus, ssoErrorCode, clearSsoStatus };
}
