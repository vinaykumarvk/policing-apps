// CMP route badge (SCR-002): which source answered — Data / Documents / Data + documents. Non-interactive.
import { useTranslation } from "react-i18next";

const KEY: Record<string, string> = { SQL: "query.route_sql", DOCS: "query.route_docs", BOTH: "query.route_both" };

export function RouteBadge({ route }: { route: string }): JSX.Element {
  const { t } = useTranslation();
  return <span className="kv-q-badge kv-q-badge--route">{t(KEY[route] ?? "query.route_sql")}</span>;
}

/** CMP-010 SyntheticDataBadge: text label (not colour only) with a fuller accessible name. */
export function SyntheticDataBadge(): JSX.Element {
  const { t } = useTranslation();
  return (
    <span className="kv-q-badge kv-q-badge--synthetic" role="note" aria-label={t("common.synthetic_aria")}>
      {t("common.synthetic")}
    </span>
  );
}
