import { useState, useEffect, useCallback } from "react";
import { AuthState, UserAccount, apiBaseUrl } from "./types";
import { signOutOfPlatform, takeReturnRoute } from "./platformAuth";

/**
 * Platform-only session (ADR-006 Phase 1): the platform access token lives only in the HttpOnly pp_at_forensic cookie
 * set by platform-api; this UI never sees, stores or sends a token. Signing in happens on platform-web; the global
 * fetch wrapper (platformAuth.ts installAppFetch) refreshes an expired token once and sends a signed-out user to
 * platform sign-in. Keys written by earlier versions (local session, cached profile) are purged.
 */
const LEGACY_STORAGE_KEYS = ["forensic_auth_user"];
const LEGACY_SESSION_KEYS = ["forensic_sso_session_exp"];

/** checking: GET /auth/me in flight; redirecting: on the way to platform sign-in; no-access / unavailable: stay. */
export type SignInStatus = "checking" | "signed-in" | "redirecting" | "no-access" | "unavailable";

function purgeLegacyKeys(): void {
  try {
    for (const k of LEGACY_STORAGE_KEYS) localStorage.removeItem(k);
    for (const k of LEGACY_SESSION_KEYS) sessionStorage.removeItem(k);
  } catch {
    // storage unavailable: nothing to purge
  }
}

interface MeUser {
  userId: string;
  username: string;
  userType?: string;
  roles?: string[];
}

function toUserAccount(u: MeUser): UserAccount {
  return {
    user_id: u.userId,
    username: u.username,
    full_name: u.username,
    user_type: u.userType ?? "",
    email: "",
    phone: "",
    is_active: true,
    roles: Array.isArray(u.roles) ? u.roles : [],
  };
}

export function useAuth() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [status, setStatus] = useState<SignInStatus>("checking");

  useEffect(() => {
    purgeLegacyKeys();
    let active = true;
    fetch(`${apiBaseUrl}/api/v1/auth/me`, { credentials: "include", headers: { accept: "application/json" } })
      .then(async (res) => {
        if (!active) return;
        if (res.ok) {
          const data = (await res.json()) as { user?: MeUser };
          if (!active) return;
          if (data.user) {
            // Back from the platform step-up round trip: restore the remembered route before the shell routes.
            const returnRoute = takeReturnRoute();
            if (returnRoute) window.history.replaceState(null, "", returnRoute);
            setAuth({ user: toUserAccount(data.user) });
            setStatus("signed-in");
            return;
          }
          setStatus("unavailable");
          return;
        }
        // 401: the fetch wrapper has already sent the browser to platform sign-in (or refreshed and retried).
        setStatus(res.status === 401 ? "redirecting" : res.status === 403 ? "no-access" : "unavailable");
      })
      .catch(() => {
        if (active) setStatus("unavailable");
      });
    return () => {
      active = false;
    };
  }, []);

  const logout = useCallback(() => {
    setAuth(null);
    setStatus("redirecting");
    purgeLegacyKeys();
    void signOutOfPlatform();
  }, []);

  /** Request options for the API: JSON + the access cookie (same-origin); never an Authorization header. */
  const authHeaders = useCallback((): RequestInit => {
    return { headers: { "Content-Type": "application/json" }, credentials: "include" };
  }, []);

  const roles: string[] = auth?.user.roles || [];

  return { auth, status, logout, authHeaders, roles };
}
