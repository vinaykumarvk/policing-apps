// DRAFTED_DOCUMENT renderer (UX SCR-010: scrollable text preview, 65ch). Text only — never rendered as HTML.
import { useTranslation } from "react-i18next";
import { text, type RendererProps } from "./shared";

function bodyOf(payload: Record<string, unknown>): string {
  return text(payload.text ?? payload.content ?? payload.body);
}

export function DraftedDocument({ payload }: RendererProps): JSX.Element {
  const { t } = useTranslation();
  const title = text(payload.title);
  return (
    <div className="signoff-renderer">
      <h3 className="signoff-renderer__heading">{title || t("renderer.document")}</h3>
      <div className="signoff-document" tabIndex={0} role="region" aria-label={t("renderer.document")}>
        {bodyOf(payload)}
      </div>
    </div>
  );
}

export function documentSummary(payload: Record<string, unknown>): string {
  return text(payload.title) || bodyOf(payload).slice(0, 120);
}
