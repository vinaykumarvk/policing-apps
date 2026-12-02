// FR-016 LLD §3 (docs/spec/ap-kavach/lld/FR-016.md): full-UI language switch (D-1), both locales
// bundled (D-2), initial language from storage with silent fallback to en (D-4, VAL-026).
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en";
import te from "./locales/te";

export const LANGUAGES = [
  { code: "en", nameKey: "common.lang_en", short: "EN" },
  { code: "te", nameKey: "common.lang_te", short: "తె" }, // i18n-ignore
] as const;
export type LanguageCode = (typeof LANGUAGES)[number]["code"];
export const STORAGE_KEY = "platform_lang";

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

/** Locale tag for Intl formatting of dates and numbers. */
export function intlLocale(language: string): string {
  return language === "te" ? "te-IN" : "en-IN";
}

/**
 * Message for a platform error code (LLD §5.1: errors.<code lower>), or the caller's fallback key when the
 * code has no message. i18n.exists avoids a missing-key lookup for unknown codes (TC-024).
 */
export function errorMessage(code: string, fallbackKey: string): string {
  const key = `errors.${code.toLowerCase()}`;
  return code && i18n.exists(key) ? i18n.t(key) : i18n.t(fallbackKey);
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

function applyLanguage(language: string): void {
  if (typeof document === "undefined") {
    return;
  }
  document.documentElement.lang = isLanguage(language) ? language : "en";
  document.title = i18n.t("shell.title");
}

applyLanguage(i18n.language);
i18n.on("languageChanged", applyLanguage);

export default i18n;
