// FR-016 LLD §3 (kavach-ui variant): full-UI language switch (D-1), both locales bundled (D-2), initial language =
// stored `kavach_lang` if valid, else SessionUser.language if valid, else en (D-4); storage failures never surface.
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en";
import te from "./locales/te";

export const LANGUAGES = [
  { code: "en", nameKey: "common.lang_en", short: "EN" },
  { code: "te", nameKey: "common.lang_te", short: "తె" }, // i18n-ignore
] as const;
export type LanguageCode = (typeof LANGUAGES)[number]["code"];
export const STORAGE_KEY = "kavach_lang";

export function isLanguage(value: unknown): value is LanguageCode {
  return value === "en" || value === "te";
}

export function readStoredLanguage(): LanguageCode | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return isLanguage(value) ? value : null;
  } catch {
    return null;
  }
}

export function storeLanguage(code: LanguageCode): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, code);
  } catch {
    /* blocked storage: the choice still applies for this session (D-4) */
  }
}

/**
 * Called once after GET /api/v1/auth/me: a valid SessionUser.language applies only when the user has not chosen a
 * language in this app (storage wins, TC-019). Never writes storage.
 */
export function applySessionLanguage(sessionLang: unknown): void {
  if (readStoredLanguage() === null && isLanguage(sessionLang) && i18n.language !== sessionLang) {
    void i18n.changeLanguage(sessionLang);
  }
}

/** Locale tag for Intl formatting of dates and numbers. */
export function intlLocale(language: string): string {
  return language === "te" ? "te-IN" : "en-IN";
}

/** Message for an API error code (errors.<code lower>), or the fallback key when the code has no message. */
export function errorMessage(code: string | null | undefined, fallbackKey: string): string {
  const key = code ? `errors.${code.toLowerCase()}` : "";
  return key && i18n.exists(key) ? i18n.t(key) : i18n.t(fallbackKey);
}

void i18n.use(initReactI18next).init({
  resources: { en: { translation: en }, te: { translation: te } },
  lng: readStoredLanguage() ?? "en",
  fallbackLng: "en",
  interpolation: { escapeValue: false },
  returnNull: false,
  initAsync: false, // bundled resources: ready before the first render (no loading state, SCR-014)
  showSupportNotice: false,
});

/** `<html lang>` follows the language; the document title is "<page> · AP KAVACH" or the brand (TC-023). */
let currentPageKey: string | null = null;
export function setPageTitle(pageKey: string | null): void {
  currentPageKey = pageKey;
  if (typeof document === "undefined") return;
  document.title = pageKey ? i18n.t("app.page_title", { page: i18n.t(pageKey) }) : i18n.t("app.brand");
}

function applyLanguage(language: string): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = isLanguage(language) ? language : "en";
  setPageTitle(currentPageKey);
}

applyLanguage(i18n.language);
i18n.on("languageChanged", applyLanguage);

export default i18n;
