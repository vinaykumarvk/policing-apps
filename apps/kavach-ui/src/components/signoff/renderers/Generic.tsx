// Unknown output types: key / value list of the payload's top-level scalars (LLD FR-012 §9.1).
import { useTranslation } from "react-i18next";
import { Row, text, type RendererProps } from "./shared";

function scalars(payload: Record<string, unknown>): Array<[string, string]> {
  return Object.entries(payload)
    .filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    .map(([k, v]) => [k, text(v)]);
}

export function Generic({ payload }: RendererProps): JSX.Element {
  const { t } = useTranslation();
  const rows = scalars(payload);
  if (rows.length === 0) return <p className="signoff-muted">{t("renderer.empty")}</p>;
  return (
    <dl className="signoff-kv">
      {rows.map(([k, v]) => (
        <Row key={k} label={k}>
          {v}
        </Row>
      ))}
    </dl>
  );
}

export function genericSummary(payload: Record<string, unknown>): string {
  return scalars(payload)
    .slice(0, 2)
    .map(([, v]) => v)
    .join(" · ");
}
