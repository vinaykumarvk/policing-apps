import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ensureLocaleLoaded } from "./i18n";
import "./bilingual.css";

/**
 * CLAUDE.md bilingual labels: English primary + the officer's secondary language stacked below.
 * The secondary language is the per-device preference `forensic_secondary_lang` (hi | pa | te | none);
 * its bundle is lazy-loaded. Without a preference only English is shown.
 */
const STORAGE_KEY = "forensic_secondary_lang";
const SECONDARY = ["hi", "pa", "te"];

function readSecondary(): string {
  try {
    const v = localStorage.getItem(STORAGE_KEY) || "none";
    return SECONDARY.includes(v) ? v : "none";
  } catch {
    return "none";
  }
}

export function useSecondaryLanguage(): string {
  const [lang] = useState(readSecondary);
  const [, setLoaded] = useState(lang === "none");
  useEffect(() => {
    if (lang === "none") return;
    ensureLocaleLoaded(lang).then(() => setLoaded(true)).catch(() => setLoaded(true));
  }, [lang]);
  return lang;
}

type Props = {
  tKey: string;
  values?: Record<string, unknown>;
  variant?: "stacked" | "inline";
  className?: string;
};

export function Bilingual({ tKey, values, variant = "stacked", className }: Props) {
  const { t } = useTranslation();
  const secondaryLang = useSecondaryLanguage();
  const en = t(tKey, { ...(values || {}), lng: "en" });
  if (secondaryLang === "none") return <>{en}</>;
  const sec = t(tKey, { ...(values || {}), lng: secondaryLang });
  if (!sec || sec === en || sec === tKey) return <>{en}</>;
  return (
    <span className={`bilingual bilingual--${variant}${className ? ` ${className}` : ""}`}>
      <span className="bilingual__primary">{en}</span>
      <span className="bilingual__secondary" lang={secondaryLang}>{sec}</span>
    </span>
  );
}
