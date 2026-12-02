import { useState, useEffect, useCallback } from "react";
import { AuthState, apiBaseUrl } from "./types";
import { fetchAuthConfig, platformLaunchUrl, readSsoToken, scrubSsoToken } from "./sso";
import { jwtExpMs, readSessionNumber, scheduleRelaunch, takeReturnRoute, trackActivity, writeSession } from "./relaunch";

/** LLD FR-008 §9.4 (D-10): saved hash route across a silent re-launch, and the SSO session expiry (epoch ms). */
export const RETURN_ROUTE_KEY = "sm_return_route";
export const SSO_SESSION_EXP_KEY = "sm_sso_session_exp";

const STORAGE_KEY = "sm_auth";

function getStoredAuth(): AuthState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.token && parsed.user) return parsed;
    }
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

  // Platform SSO: when launched from the policing platform with #sso=<token>,
  // exchange the launch token for a local Social Media session before login.
  useEffect(() => {
    const ssoToken = readSsoToken();
    if (!ssoToken) return;
    scrubSsoToken();
    fetch(`${apiBaseUrl}/api/v1/auth/platform-sso`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: ssoToken }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(typeof data.error === "string" ? data.error : "PLATFORM_SSO_TOKEN_INVALID");
        const newAuth: AuthState = { user: data.user, token: data.token };
        setAuth(newAuth);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(newAuth));
        // D-10: only platform-launched sessions re-launch silently; direct-login (dev/test) sessions never do.
        writeSession(SSO_SESSION_EXP_KEY, String(jwtExpMs(data.token) ?? Date.now() + 15 * 60_000));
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
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "Invalid credentials");
    const newAuth: AuthState = { user: data.user, token: data.token };
    setAuth(newAuth);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(newAuth));
    return newAuth;
  };

  const logout = useCallback(() => {
    const stored = getStoredAuth();
    if (stored?.token) {
      fetch(`${apiBaseUrl}/api/v1/auth/logout`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${stored.token}` },
      }).catch(() => {});
    }
    setAuth(null);
    writeSession(SSO_SESSION_EXP_KEY, null);
    localStorage.removeItem(STORAGE_KEY);
  }, []);

  const authHeaders = useCallback((): RequestInit => {
    const stored = getStoredAuth();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (stored?.token) headers.Authorization = `Bearer ${stored.token}`;
    return { headers };
  }, []);

  // Verify session on mount
  useEffect(() => {
    const stored = getStoredAuth();
    if (!stored?.token) return;
    fetch(`${apiBaseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${stored.token}` },
    })
      .then((res) => {
        if (!res.ok) { setAuth(null); localStorage.removeItem(STORAGE_KEY); }
      })
      .catch(() => {});
  }, []);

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
