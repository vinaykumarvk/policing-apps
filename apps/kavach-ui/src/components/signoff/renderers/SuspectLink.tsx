// SUSPECT_LINK renderer (UX SCR-010: the two subjects + link type).
import { useTranslation } from "react-i18next";
import { Row, list, text, type RendererProps } from "./shared";

function subjectsOf(payload: Record<string, unknown>): string[] {
  const s = list(payload.subjects).map(text).filter(Boolean);
  if (s.length > 0) return s;
  return [text(payload.subjectA), text(payload.subjectB)].filter(Boolean);
}

export function SuspectLink({ payload }: RendererProps): JSX.Element {
  const { t } = useTranslation();
  const subjects = subjectsOf(payload);
  return (
    <dl className="signoff-kv">
      <Row label={t("renderer.subjects")}>
        <ul className="signoff-list">
          {subjects.map((s, i) => (
            <li key={`${s}-${i}`}>{s}</li>
          ))}
        </ul>
      </Row>
      <Row label={t("renderer.link_type")}>{text(payload.linkType)}</Row>
    </dl>
  );
}

export function suspectLinkSummary(payload: Record<string, unknown>): string {
  return [subjectsOf(payload).join(" ↔ "), text(payload.linkType)].filter(Boolean).join(" · ");
}
