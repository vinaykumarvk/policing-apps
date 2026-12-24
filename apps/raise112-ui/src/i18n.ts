import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en";
import te from "./locales/te";

const KEY = "raise112_lang";
export type Language = "en" | "te";

function stored(): Language {
  try {
    return window.localStorage.getItem(KEY) === "te" ? "te" : "en";
  } catch {
    return "en"; // storage blocked
  }
}

export function setLanguage(l: Language): void {
  try {
    window.localStorage.setItem(KEY, l);
  } catch {
    /* the choice still applies until the page closes */
  }
  void i18n.changeLanguage(l);
}

void i18n.use(initReactI18next).init({
  resources: { en: { translation: en }, te: { translation: te } },
  lng: stored(),
  fallbackLng: "en",
  keySeparator: false, // keys are flat: "app.brand"
  interpolation: { escapeValue: false },
  initAsync: false,
  showSupportNotice: false,
});

const applyLang = (l: string) => {
  if (typeof document !== "undefined") document.documentElement.lang = l;
};
applyLang(i18n.language);
i18n.on("languageChanged", applyLang);

const DAY = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
/** The time, with the date when it is not today: yesterday's call must not look like today's. */
export function when(iso: string | Date, now = new Date()): string {
  const d = new Date(iso);
  const locale = i18n.language === "te" ? "te-IN" : "en-IN";
  return DAY(d) === DAY(now) ? d.toLocaleTimeString(locale, { timeZone: "Asia/Kolkata" }) : d.toLocaleString(locale, { timeZone: "Asia/Kolkata" });
}

export default i18n;
