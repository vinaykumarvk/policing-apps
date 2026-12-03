// RISK_FLAG renderer (UX SCR-010: score + subject reference).
import { useTranslation } from "react-i18next";
import { Row, text, type RendererProps } from "./shared";

export function RiskFlag({ payload }: RendererProps): JSX.Element {
  const { t } = useTranslation();
  const subject = text(payload.personRef ?? payload.subjectRef ?? payload.subject);
  return (
    <dl className="signoff-kv">
      <Row label={t("renderer.score")}>{text(payload.score)}</Row>
      {subject ? <Row label={t("renderer.subject")}>{subject}</Row> : null}
    </dl>
  );
}

export function riskFlagSummary(payload: Record<string, unknown>): string {
  return [text(payload.score), text(payload.personRef ?? payload.subjectRef ?? payload.subject)].filter(Boolean).join(" · ");
}
