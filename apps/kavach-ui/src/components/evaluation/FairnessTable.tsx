// SCR-012 fairness table (BR-G7; LLD FR-013 §8, FR-010 §7.4): risk (person-level) models only — one row per group
// (district, gender) with precision, recall, false-positive rate, selection rate and support; every value is
// synthetic. Table on desktop, cards < 48rem (data-label).
import { useTranslation } from "react-i18next";
import type { FairnessRow } from "../../api/evaluation";
import { useMetricFormat } from "./MetricTable";

const METRICS = ["PRECISION", "RECALL", "FPR", "SELECTION_RATE"] as const;

export function FairnessTable({ rows }: { rows: FairnessRow[] }): JSX.Element | null {
  const { t } = useTranslation();
  const fmt = useMetricFormat();
  if (rows.length === 0) return null;
  const groups = new Map<string, { dim: string; value: string; support: number; m: Record<string, number> }>();
  for (const r of rows) {
    const k = `${r.groupDimension}|${r.groupValue}`;
    const g = groups.get(k) ?? { dim: r.groupDimension, value: r.groupValue, support: r.support, m: {} };
    g.m[r.metric] = r.value;
    g.support = Math.max(g.support, r.support);
    groups.set(k, g);
  }
  const ordered = [...groups.values()].sort((a, b) => a.dim.localeCompare(b.dim) || a.value.localeCompare(b.value));
  return (
    <table className="eval-table eval-fairness">
      <caption className="eval-table__caption">{t("eval.fairness")}</caption>
      <thead>
        <tr>
          <th scope="col">{t("eval.group_dimension")}</th>
          <th scope="col">{t("eval.group")}</th>
          {METRICS.map((m) => (
            <th key={m} scope="col">
              {t(`eval.metric.${m}`)}
            </th>
          ))}
          <th scope="col">{t("eval.support")}</th>
          <th scope="col">{t("eval.data")}</th>
        </tr>
      </thead>
      <tbody>
        {ordered.map((g) => (
          <tr key={`${g.dim}|${g.value}`}>
            <td data-label={t("eval.group_dimension")}>{t(`eval.dimension.${g.dim}`)}</td>
            <th scope="row" data-label={t("eval.group")} className="eval-mono">
              {g.value}
            </th>
            {METRICS.map((m) => (
              <td key={m} data-label={t(`eval.metric.${m}`)} className="eval-num">
                {fmt(g.m[m])}
              </td>
            ))}
            <td data-label={t("eval.support")} className="eval-num">
              {g.support}
            </td>
            <td data-label={t("eval.data")}>
              <span className="eval-synthetic">{t("eval.data_synthetic")}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
