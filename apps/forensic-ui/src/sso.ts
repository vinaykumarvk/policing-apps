// Platform sign-in helpers (LLD FR-015 §2.5, WP-4 / SCR-016).
// Launch tokens arrive only in the URL fragment (#sso=…); the fragment never reaches a server.
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ensureLocaleLoaded } from "./i18n";
import { apiBaseUrl } from "./types";

/** Launch slug of this app on the platform (`/domains/<slug>`). */
export const APP_SLUG = "forensic";
/** Used when the auth-config request fails (LLD WP-4 domainGetAuthConfig default). */
export const DEFAULT_PLATFORM_LOGIN_URL = "http://localhost:8088/";

/** Fragment parameters that carry tokens and must never stay in the address bar or history. */
const TOKEN_PARAMS = ["sso", "dlg"];

/** Platform launch token from `#sso=<token>` only; a `?sso=` query value is ignored (D-5). */
export function readSsoToken(): string | null {
  try {
    // Normally captured (and already removed from the URL) by the inline script in index.html before this bundle ran.
    const captured = (window as unknown as { __platformSso?: { sso: string | null } }).__platformSso;
    if (captured) return captured.sso ?? null;
    return new URLSearchParams(window.location.hash.replace(/^#/, "")).get("sso");
  } catch {
    return null;
  }
}

/** Removes `sso` and `dlg` from the fragment (other fragment params and the query are kept). */
export function scrubSsoToken(): void {
  try {
    delete (window as unknown as { __platformSso?: unknown }).__platformSso;
  } catch {
    // ignore
  }
  try {
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    for (const p of TOKEN_PARAMS) hash.delete(p);
    const h = hash.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${h ? `#${h}` : ""}`);
  } catch {
    // history unavailable: nothing else to scrub
  }
}

export interface AuthConfig {
  directLogin: boolean;
  platformLoginUrl: string;
}

/** GET /api/v1/auth/config (API-DOM-AUTH-002). Throws on network error or non-2xx. */
export async function fetchAuthConfig(): Promise<AuthConfig> {
  const res = await fetch(`${apiBaseUrl}/api/v1/auth/config`, { credentials: "include" });
  if (!res.ok) throw new Error(`AUTH_CONFIG_${res.status}`);
  const data = (await res.json()) as Partial<AuthConfig>;
  return {
    directLogin: data.directLogin === true,
    platformLoginUrl: typeof data.platformLoginUrl === "string" && data.platformLoginUrl ? data.platformLoginUrl : DEFAULT_PLATFORM_LOGIN_URL,
  };
}

/** `<platform>/domains/<slug>` — the platform signs the user in (password + TOTP) and launches back here. */
export function platformLaunchUrl(platformLoginUrl: string): string {
  try {
    return new URL(`domains/${APP_SLUG}`, platformLoginUrl).toString();
  } catch {
    return new URL(`domains/${APP_SLUG}`, DEFAULT_PLATFORM_LOGIN_URL).toString();
  }
}

export function goToPlatform(platformLoginUrl: string): void {
  window.location.assign(platformLaunchUrl(platformLoginUrl));
}

// ── FR-015 WP-5: report-publish step-up ──

/** sessionStorage key holding the hash route to restore after a platform round trip (FR-008 §9.4 routeKey). */
export const RETURN_ROUTE_KEY = "forensic_return_route";
/** Only in-app hash routes are restored (FR-008 §9.4). */
const RETURN_ROUTE_RE = /^#\/[A-Za-z0-9/_-]{0,200}$/;

/** `<platform>/domains/forensic?stepup=report_publish` — the platform re-verifies TOTP, then launches back here. */
export function stepUpLaunchUrl(platformLoginUrl: string): string {
  const path = `domains/${APP_SLUG}?stepup=report_publish`;
  try {
    return new URL(path, platformLoginUrl).toString();
  } catch {
    return new URL(path, DEFAULT_PLATFORM_LOGIN_URL).toString();
  }
}

/**
 * Remembers the current route, then leaves for the platform step-up. The user presses Publish again after returning;
 * the mutation is never replayed automatically.
 */
export async function goToPlatformStepUp(): Promise<void> {
  try {
    window.sessionStorage.setItem(RETURN_ROUTE_KEY, window.location.hash);
  } catch {
    // storage blocked: the user lands on the default route after the round trip
  }
  let platformLoginUrl = DEFAULT_PLATFORM_LOGIN_URL;
  try {
    platformLoginUrl = (await fetchAuthConfig()).platformLoginUrl;
  } catch {
    // config unreachable: default platform URL
  }
  window.location.assign(stepUpLaunchUrl(platformLoginUrl));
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

const PRE_AUTH_LANGS = ["te", "hi", "pa"];

/** Language for the pre-sign-in screens: the first browser language this app ships (te, hi, pa), else en. */
export function preAuthLanguage(): string {
  try {
    const langs = navigator.languages?.length ? navigator.languages : [navigator.language];
    for (const l of langs) {
      const base = String(l || "").toLowerCase().split("-")[0];
      if (base === "en") return "en";
      if (PRE_AUTH_LANGS.includes(base)) return base;
    }
  } catch {
    // fall through
  }
  return "en";
}

/**
 * Translator for the pre-sign-in screens (redirect card, SsoGate). The signed-in app keeps its
 * English-primary + secondary-language model; before sign-in there is no settings screen, so the
 * browser language decides (FR-016 / BR-G5).
 */
export function usePreAuthT(): { t: (key: string, options?: Record<string, unknown>) => string; lang: string } {
  const { t: baseT } = useTranslation();
  const [lang] = useState(preAuthLanguage);
  const [, setLoaded] = useState(lang === "en");
  useEffect(() => {
    if (lang === "en") return;
    ensureLocaleLoaded(lang).then(() => setLoaded(true)).catch(() => setLoaded(true));
  }, [lang]);
  const t = useCallback(
    (key: string, options?: Record<string, unknown>) => baseT(key, { ...(options ?? {}), lng: lang }) as string,
    [baseT, lang],
  );
  return { t, lang };
}
