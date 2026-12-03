// LEGAL_SECTION_SUGGESTION renderer (UX SCR-010: act + section list with titles).
import { useTranslation } from "react-i18next";
import { list, obj, text, type RendererProps } from "./shared";

export function sectionLabel(s: unknown): string {
  if (typeof s === "string") return s;
  const o = obj(s);
  const head = [text(o.act), text(o.section)].filter(Boolean).join(" ");
  const title = text(o.title);
  return title ? `${head} — ${title}` : head;
}

export function sectionsOf(payload: Record<string, unknown>): unknown[] {
  return list(payload.sections);
}

export function LegalSuggestion({ payload }: RendererProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="signoff-renderer">
      <h3 className="signoff-renderer__heading">{t("renderer.sections")}</h3>
      <ul className="signoff-list">
        {sectionsOf(payload).map((s, i) => (
          <li key={i}>{sectionLabel(s)}</li>
        ))}
      </ul>
    </div>
  );
}

export function legalSummary(payload: Record<string, unknown>): string {
  return sectionsOf(payload).map(sectionLabel).filter(Boolean).slice(0, 3).join(", ");
}
