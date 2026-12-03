// ESCALATION renderer (UX SCR-010: reason).
import { useTranslation } from "react-i18next";
import { Row, text, type RendererProps } from "./shared";

export function Escalation({ payload }: RendererProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <dl className="signoff-kv">
      <Row label={t("renderer.reason")}>{text(payload.reason)}</Row>
    </dl>
  );
}

export function escalationSummary(payload: Record<string, unknown>): string {
  return text(payload.reason);
}
