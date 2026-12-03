// SCR-012 CMP-037 MetricRow with baseline (LLD FR-013 §8; AC-013-2, AC-013-5, BR-G1): columns Metric, Value, Simple
// baseline, Required, Result (icon + word), Data ("synthetic" on EVERY row). Desktop table; < 48rem each row becomes a
// card with td::before labels (data-label). Forecast series rows are listed with their series key.
import { useTranslation } from "react-i18next";
import type { Metric } from "../../api/evaluation";
import { intlLocale } from "../../i18n";

export function useMetricFormat(): (v: number | null | undefined) => string {
  const { i18n } = useTranslation();
  const nf = new Intl.NumberFormat(intlLocale(i18n.language), { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  return (v) => (v === null || v === undefined || Number.isNaN(v) ? "—" : nf.format(v));
}

/** MASE passes iff value < threshold; every other thresholded metric iff value ≥ threshold (LLD FR-013 D-8). */
export function requiredText(t: (k: string, o?: Record<string, unknown>) => string, m: Metric, fmt: (v: number) => string): string {
  if (m.threshold === null || m.threshold === undefined) return t("eval.no_threshold");
  return m.metric === "MASE" ? t("eval.required_below", { value: fmt(m.threshold) }) : t("eval.required_at_least", { value: fmt(m.threshold) });
}

export interface MetricTableProps {
  metrics: Metric[];
  /** show the series column (forecast "Show all series") */
  withSeries?: boolean;
  caption: string;
}

export function MetricTable({ metrics, withSeries = false, caption }: MetricTableProps): JSX.Element {
  const { t } = useTranslation();
  const fmt = useMetricFormat();
  return (
    <table className="eval-table eval-metrics">
      <caption className="eval-table__caption">{caption}</caption>
      <thead>
        <tr>
          <th scope="col">{t("eval.metric")}</th>
          {withSeries ? <th scope="col">{t("eval.series")}</th> : null}
          <th scope="col">{t("eval.value")}</th>
          <th scope="col">{t("eval.baseline")}</th>
          <th scope="col">{t("eval.threshold")}</th>
          <th scope="col">{t("eval.result")}</th>
          <th scope="col">{t("eval.data")}</th>
        </tr>
      </thead>
      <tbody>
        {metrics.map((m) => {
          const result = m.passed === true ? "pass" : m.passed === false ? "fail" : "none";
          return (
            <tr key={`${m.metric}|${m.seriesKey ?? "ALL"}`} className={`eval-metric eval-metric--${result}`} data-metric={m.metric} data-series={m.seriesKey ?? "ALL"}>
              <th scope="row" data-label={t("eval.metric")} className="eval-metric__name">
                {t(`eval.metric.${m.metric}`)}
              </th>
              {withSeries ? (
                <td data-label={t("eval.series")} className="eval-mono">
                  {m.seriesKey ?? "ALL"}
                </td>
              ) : null}
              <td data-label={t("eval.value")} className="eval-num">
                {fmt(m.value)}
              </td>
              <td data-label={t("eval.baseline")} className="eval-num eval-metric__baseline">
                {fmt(m.baselineValue)}
              </td>
              <td data-label={t("eval.threshold")}>{requiredText(t, m, (v) => fmt(v))}</td>
              <td data-label={t("eval.result")} className="eval-metric__result">
                {result === "none" ? (
                  <span className="eval-result eval-result--none">{t("eval.report_only")}</span>
                ) : (
                  <span className={`eval-result eval-result--${result}`}>
                    <span aria-hidden="true" className="eval-result__icon">
                      {result === "pass" ? "✓" : "✗"}
                    </span>
                    {t(result === "pass" ? "eval.pass" : "eval.fail")}
                  </span>
                )}
              </td>
              <td data-label={t("eval.data")}>
                <span className="eval-synthetic">{t("eval.data_synthetic")}</span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
