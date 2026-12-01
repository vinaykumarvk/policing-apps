import { useState, useEffect, useCallback } from "react";
import { AuthState, UserAccount, apiBaseUrl } from "./types";

const STORAGE_USER = "dopams_auth_user";
const STORAGE_TOKEN = "dopams_auth_token";

function getStoredAuth(): AuthState | null {
  try {
    const u = localStorage.getItem(STORAGE_USER);
    const t = localStorage.getItem(STORAGE_TOKEN);
    if (u && t) return { user: JSON.parse(u), token: t };
  } catch {}
  return null;
}

/** Platform launch token: #sso=<token> (current) or ?sso=<token> (older links). */
function readSsoToken(): string | null {
  try {
    const fromHash = new URLSearchParams(window.location.hash.replace(/^#/, "")).get("sso");
    return fromHash ?? new URLSearchParams(window.location.search).get("sso");
  } catch {
    return null;
  }
}

/** Remove the launch token from the address bar and browser history. */
function scrubSsoToken(): void {
  const search = new URLSearchParams(window.location.search);
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  search.delete("sso");
  hash.delete("sso");
  const q = search.toString();
  const h = hash.toString();
  window.history.replaceState(null, "", `${window.location.pathname}${q ? `?${q}` : ""}${h ? `#${h}` : ""}`);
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

  // Platform SSO: when launched from the policing platform with #sso=<token>,
  // exchange the launch token for a local session before showing the login.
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
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || "SSO failed");
        const newAuth: AuthState = { user: data.user, token: data.token };
        setAuth(newAuth);
        localStorage.setItem(STORAGE_USER, JSON.stringify(data.user));
        localStorage.setItem(STORAGE_TOKEN, data.token);
        setSsoStatus(null);
      })
      .catch((err) => {
        console.warn("Platform SSO failed:", err instanceof Error ? err.message : "unknown");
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
    localStorage.setItem(STORAGE_USER, JSON.stringify(data.user));
    localStorage.setItem(STORAGE_TOKEN, data.token);
    return newAuth;
  };

  const logout = useCallback(() => {
    const token = localStorage.getItem(STORAGE_TOKEN);
    fetch(`${apiBaseUrl}/api/v1/auth/logout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }).catch((err) => { console.warn("Logout request failed:", err instanceof Error ? err.message : "unknown"); });
    setAuth(null);
    localStorage.removeItem(STORAGE_USER);
    localStorage.removeItem(STORAGE_TOKEN);
  }, []);

  const authHeaders = useCallback((): RequestInit => {
    const token = localStorage.getItem(STORAGE_TOKEN);
    return {
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    };
  }, []);

  // Verify session on mount
  useEffect(() => {
    const token = localStorage.getItem(STORAGE_TOKEN);
    if (!token) return;
    fetch(`${apiBaseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => {
        if (!res.ok) {
          setAuth(null);
          localStorage.removeItem(STORAGE_USER);
          localStorage.removeItem(STORAGE_TOKEN);
        }
      })
      .catch((err) => { console.warn("Session verify failed:", err instanceof Error ? err.message : "unknown"); });
  }, []);

  const clearSsoStatus = useCallback(() => setSsoStatus(null), []);

  const roles: string[] = auth?.user.roles || [];

  return { auth, login, logout, authHeaders, roles, ssoStatus, clearSsoStatus };
}
