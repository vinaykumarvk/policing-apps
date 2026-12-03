// SCR-008 cards (LLD FR-011 §10.4): KpiTile (StatCard), TrendChart (recharts ComposedChart: weekly counts, dashed
// forecast, 80 % band; text summary; 'Show as table'), CrimeMixCard (bars + table), AnomalyList, IssuedPlanCard.
// A tile whose value is null shows dashboard.not_available — never 0 (D-12, AT-FR011-10).
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Area, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { NetworkError, isSessionEnded } from "../../auth/session";
import { fetchAnomalies, fetchTrends, type Anomaly, type KpiTile as Tile, type TrendResponse } from "../../api/dashboards";
import { crimeHeadName, type CrimeHead } from "../../api/crimeHeads";
import { ErrorAlert, SkeletonBlock, StaleDataNotice, formatNumber, formatTime } from "./common";

type T = (k: string, o?: Record<string, unknown>) => string;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Exception tiles: a value > 0 gets the critical border plus the count in text. */
const EXCEPTION = new Set(["OPEN_ALERTS", "PENDING_SIGNOFFS", "PENDENCY_90"]);

export function tileNumber(tile: Tile): number | null {
  const v = tile.value as Record<string, unknown> | number | null;
  if (v === null || v === undefined) return null;
  if (isNum(v)) return v;
  if (tile.kpi === "PENDING_SIGNOFFS" && isNum((v as { count?: unknown }).count)) return (v as { count: number }).count;
  return null;
}

function deltaText(t: T, value: number, baseline: unknown, days: number): string | null {
  if (!isNum(baseline)) return null;
  if (value === baseline) return t("dashboard.delta_same", { days });
  if (baseline === 0) return t(value > baseline ? "dashboard.delta_up_from_zero" : "dashboard.delta_same", { days, count: value });
  const pct = Math.round((Math.abs(value - baseline) / baseline) * 100);
  return t(value > baseline ? "dashboard.delta_up" : "dashboard.delta_down", { percent: pct, days });
}

export function KpiTile({ tile, days, heads, lang, onDrill, t }: { tile: Tile; days: number; heads: CrimeHead[]; lang: string; onDrill?: () => void; t: T }): JSX.Element {
  const label = t(tile.labelKey ?? `dashboard.kpi.${tile.kpi.toLowerCase()}`);
  const v = tile.value as Record<string, unknown> | number | null | undefined;
  let main = t("dashboard.not_available");
  let sub: string | null = null;
  const n = tileNumber(tile);
  if (v !== null && v !== undefined) {
    if (n !== null) main = formatNumber(n, lang);
    if (tile.kpi === "PENDING_SIGNOFFS" && typeof v === "object") {
      const o = v as { expiringWithinHour?: number; partial?: boolean };
      sub = [isNum(o.expiringWithinHour) && o.expiringWithinHour > 0 ? t("dashboard.expiring_soon", { count: o.expiringWithinHour }) : null, o.partial ? t("dashboard.signoffs_partial") : null]
        .filter(Boolean)
        .join(" ");
    } else if (tile.kpi === "CRIME_HEAD_MIX" && typeof v === "object") {
      const items = ((v as { items?: Array<{ code: string; share: number }> }).items ?? []) as Array<{ code: string; share: number }>;
      main = items[0] ? crimeHeadName(items[0].code, heads, lang) : t("dashboard.no_data");
      sub = items[0] ? t("dashboard.share", { percent: Math.round(items[0].share * 100) }) : null;
    } else if (tile.kpi === "FORECAST_4W" && typeof v === "object") {
      const weeks = ((v as { weeks?: Array<{ predicted: number }> }).weeks ?? []) as Array<{ predicted: number }>;
      const total = weeks.reduce((s, w) => s + Number(w.predicted || 0), 0);
      main = formatNumber(Math.round(total), lang);
      sub = t("dashboard.forecast_tile", { crimeHead: crimeHeadName(String((v as { crimeHead?: string }).crimeHead ?? ""), heads, lang) });
    } else if (tile.kpi === "RECO_STATUS" && typeof v === "object") {
      const o = v as Record<string, number>;
      main = formatNumber(Number(o.ISSUED ?? 0), lang);
      sub = t("dashboard.reco_summary", { pending: o.PENDING_SIGNOFF ?? 0, signed: o.SIGNED ?? 0, issued: o.ISSUED ?? 0, expired: o.EXPIRED ?? 0 });
    }
  }
  const delta = n !== null ? deltaText(t, n, tile.baseline, days) : null;
  const critical = EXCEPTION.has(tile.kpi) && n !== null && n > 0;
  const body = (
    <>
      <span className="kpi-tile__label">{label}</span>
      <span className="kpi-tile__value">{main}</span>
      {sub ? <span className="kpi-tile__sub">{sub}</span> : null}
      {delta ? <span className="kpi-tile__delta">{delta}</span> : null}
      <span className="kpi-tile__synthetic">{t("common.synthetic")}</span>
      {onDrill ? (
        <span className="kpi-tile__chevron" aria-hidden="true">
          ›
        </span>
      ) : null}
    </>
  );
  const cls = `kpi-tile${critical ? " kpi-tile--critical" : ""}`;
  return onDrill ? (
    <button type="button" className={`${cls} kpi-tile--clickable`} data-kpi={tile.kpi} onClick={onDrill}>
      {body}
    </button>
  ) : (
    <div className={cls} data-kpi={tile.kpi}>
      {body}
    </div>
  );
}

interface ChartRow {
  week: string;
  count: number | null;
  forecast: number | null;
  band: [number, number] | null;
}

export function TrendChart({
  nodePath,
  heads,
  defaultHead,
  reducedMotion,
  onSessionEnded,
}: {
  nodePath: string;
  heads: CrimeHead[];
  defaultHead: string | null;
  reducedMotion: boolean;
  onSessionEnded: () => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const id = useId();
  const tops = heads.filter((h) => !h.parentCode);
  const [head, setHead] = useState<string | null>(defaultHead);
  const [state, setState] = useState<{ kind: "loading" } | { kind: "error"; offline: boolean } | { kind: "ready"; data: TrendResponse }>({ kind: "loading" });
  const [asTable, setAsTable] = useState(false);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!head && defaultHead) setHead(defaultHead);
  }, [defaultHead, head]);
  useEffect(() => {
    if (!head) return undefined;
    let live = true;
    setState({ kind: "loading" });
    fetchTrends(nodePath, head).then(
      (data) => live && setState({ kind: "ready", data }),
      (err) => {
        if (!live) return;
        if (isSessionEnded(err)) return onSessionEnded();
        setState({ kind: "error", offline: err instanceof NetworkError });
      },
    );
    return () => {
      live = false;
    };
  }, [nodePath, head, n, onSessionEnded]);

  const lang = i18n.language;
  const weekLabel = (d: string) => formatTime(`${d}T00:00:00+05:30`, lang, { day: "numeric", month: "short" });
  let rows: ChartRow[] = [];
  let summary = "";
  let note = "";
  if (state.kind === "ready") {
    const raw = state.data;
    const d = { ...raw, weeks: raw.weeks ?? [], forecast: raw.forecast ?? [], forecastScope: raw.forecastScope ?? { level: "NONE" as const, districtPath: null } };
    rows = [
      ...d.weeks.map((w) => ({ week: w.weekStart, count: w.count, forecast: null, band: null })),
      ...d.forecast.map((f) => ({
        week: f.weekStart,
        count: null,
        forecast: Number(f.predicted),
        band: f.lower80 !== null && f.upper80 !== null && f.lower80 !== undefined && f.upper80 !== undefined ? ([Number(f.lower80), Number(f.upper80)] as [number, number]) : null,
      })),
    ];
    const top = [...d.weeks].sort((a, b) => b.count - a.count)[0];
    summary = top
      ? t("dashboard.trend_summary", {
          week: weekLabel(top.weekStart),
          count: top.count,
          forecast: d.forecast.length > 0 ? d.forecast.map((f) => Math.round(Number(f.predicted))).join(", ") : t("dashboard.not_available"),
        })
      : t("dashboard.no_data");
    const district = lang === "te" ? d.forecastScope.districtNameTe ?? d.forecastScope.districtNameEn : d.forecastScope.districtNameEn;
    if (d.forecastScope.level === "CONTAINING_DISTRICT") note = t("dashboard.forecast_district_only", { district: district ?? d.forecastScope.districtPath ?? "" });
    else if (d.forecastScope.level === "OWN_DISTRICT") note = t("dashboard.forecast_label");
    else note = t("dashboard.forecast_none");
  }
  return (
    <section className="dash-card dash-card--trend" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`} className="dash-card__title">
        {t("dashboard.trend")}
      </h2>
      <div className="fr-filters" role="group" aria-label={t("dashboard.crime_head")}>
        {(head && !tops.some((h) => h.code === head) ? [{ code: head, nameEn: crimeHeadName(head, heads, lang), nameTe: crimeHeadName(head, heads, lang) }, ...tops] : tops).map((h) => (
          <button key={h.code} type="button" className="filter-chip" aria-pressed={head === h.code} onClick={() => setHead(h.code)}>
            {lang === "te" ? h.nameTe || h.nameEn : h.nameEn}
          </button>
        ))}
      </div>
      {!head ? <p className="fr-muted">{t("dashboard.no_data")}</p> : null}
      {head && state.kind === "loading" ? <SkeletonBlock lines={4} /> : null}
      {head && state.kind === "error" ? <ErrorAlert message={state.offline ? t("common.network_error") : t("dashboard.trend_error")} onRetry={() => setN((x) => x + 1)} /> : null}
      {state.kind === "ready" ? (
        <>
          {state.data.provenance?.stale ? <StaleDataNotice kind="stale" time={formatTime(state.data.provenance.computedAt ?? null, lang) || t("map.never_computed")} /> : null}
          <p className="dash-card__summary">{summary}</p>
          <p className="fr-muted dash-card__note">{note}</p>
          {!asTable ? (
            <div className="trend-chart" aria-hidden="true">
              <ResponsiveContainer width="100%" height={240}>
                <ComposedChart accessibilityLayer={false} data={rows} margin={{ top: 8, right: 8, bottom: 0, left: -16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" />
                  <XAxis dataKey="week" tickFormatter={weekLabel} tick={{ fontSize: 11 }} minTickGap={16} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                  <Tooltip labelFormatter={(l) => weekLabel(String(l))} />
                  <Area dataKey="band" name={t("dashboard.forecast_band")} stroke="none" fill="var(--color-brand-soft)" isAnimationActive={!reducedMotion} connectNulls />
                  <Line dataKey="count" name={t("dashboard.weekly_firs")} stroke="var(--color-brand)" dot={false} strokeWidth={2} isAnimationActive={!reducedMotion} />
                  <Line dataKey="forecast" name={t("dashboard.forecast")} stroke="var(--color-warning)" strokeDasharray="6 4" strokeWidth={2} isAnimationActive={!reducedMotion} />
                </ComposedChart>
              </ResponsiveContainer>
              <p className="trend-chart__legend">
                <span className="trend-chart__key trend-chart__key--count" /> {t("dashboard.weekly_firs")} <span className="trend-chart__key trend-chart__key--forecast" /> {t("dashboard.forecast")}
              </p>
            </div>
          ) : (
            <table className="fr-table">
              <thead>
                <tr>
                  <th scope="col">{t("dashboard.col_week")}</th>
                  <th scope="col">{t("dashboard.weekly_firs")}</th>
                  <th scope="col">{t("dashboard.forecast")}</th>
                  <th scope="col">{t("dashboard.forecast_band")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.week}>
                    <td data-label={t("dashboard.col_week")}>{weekLabel(r.week)}</td>
                    <td data-label={t("dashboard.weekly_firs")}>{r.count ?? ""}</td>
                    <td data-label={t("dashboard.forecast")}>{r.forecast !== null ? Math.round(r.forecast) : ""}</td>
                    <td data-label={t("dashboard.forecast_band")}>{r.band ? `${Math.round(r.band[0])}–${Math.round(r.band[1])}` : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <button type="button" className="kv-btn kv-btn--ghost fr-btn" aria-pressed={asTable} onClick={() => setAsTable((v) => !v)}>
            {t(asTable ? "common.show_chart" : "common.show_table")}
          </button>
        </>
      ) : null}
    </section>
  );
}

export function CrimeMixCard({ tile, heads }: { tile: Tile | undefined; heads: CrimeHead[] }): JSX.Element | null {
  const { t, i18n } = useTranslation();
  const id = useId();
  const v = tile?.value as { total?: number; items?: Array<{ code: string; count: number; share: number }> } | null | undefined;
  if (!tile) return null;
  return (
    <section className="dash-card" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`} className="dash-card__title">
        {t("dashboard.crime_mix")}
      </h2>
      {!v ? (
        <p className="fr-muted">{t("dashboard.not_available")}</p>
      ) : (v.items ?? []).length === 0 ? (
        <p className="fr-muted">{t("dashboard.no_data")}</p>
      ) : (
        <table className="fr-table mix-table">
          <thead>
            <tr>
              <th scope="col">{t("dashboard.crime_head")}</th>
              <th scope="col">{t("dashboard.col_count")}</th>
              <th scope="col">{t("dashboard.col_share")}</th>
            </tr>
          </thead>
          <tbody>
            {(v.items ?? []).map((it) => (
              <tr key={it.code}>
                <td data-label={t("dashboard.crime_head")}>{crimeHeadName(it.code, heads, i18n.language)}</td>
                <td data-label={t("dashboard.col_count")}>{formatNumber(it.count, i18n.language)}</td>
                <td data-label={t("dashboard.col_share")}>
                  <span className="mix-bar" aria-hidden="true">
                    <span className="mix-bar__fill" style={{ width: `${Math.round(it.share * 100)}%` }} />
                  </span>
                  {` ${Math.round(it.share * 100)}%`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function AnomalyList({ nodePath, heads, onSessionEnded }: { nodePath: string; heads: CrimeHead[]; onSessionEnded: () => void }): JSX.Element {
  const { t, i18n } = useTranslation();
  const id = useId();
  const [items, setItems] = useState<Anomaly[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setItems(null);
    setFailed(false);
    fetchAnomalies(nodePath, 5).then(
      (r) => live && setItems(Array.isArray(r.items) ? r.items : []),
      (err) => {
        if (!live) return;
        if (isSessionEnded(err)) return onSessionEnded();
        setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [nodePath, onSessionEnded]);
  return (
    <section className="dash-card" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`} className="dash-card__title">
        {t("dashboard.anomalies")}
      </h2>
      {failed ? <p className="fr-muted">{t("map.layer_error")}</p> : null}
      {!failed && items === null ? <SkeletonBlock lines={2} /> : null}
      {items && items.length === 0 ? <p className="fr-muted">{t("dashboard.no_anomalies")}</p> : null}
      {items && items.length > 0 ? (
        <ul className="anomaly-list">
          {items.map((a) => (
            <li key={`${a.psCd}-${a.crimeHeadCd}-${a.weekStart}`}>
              {t("dashboard.anomaly_item", { station: a.psCd, crimeHead: crimeHeadName(a.crimeHeadCd, heads, i18n.language), week: formatTime(`${a.weekStart}T00:00:00+05:30`, i18n.language, { dateStyle: "medium" }) })}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

interface Plan {
  recommendationId: string;
  expiresAt: string;
  issuedBy: string;
  issuedAt: string;
  areas: Array<{ rankNo: number; psCd: string; beatOfficers: number; vehicles: number }>;
}

export function IssuedPlanCard({ tile }: { tile: Tile }): JSX.Element {
  const { t, i18n } = useTranslation();
  const id = useId();
  const v = tile.value as { shift?: string; plans?: Plan[] } | null;
  const shift = v?.shift ? t(`dashboard.shift_${v.shift.toLowerCase()}`) : "";
  return (
    <section className="dash-card dash-card--plan" aria-labelledby={`${id}-h`} data-kpi="ISSUED_PLAN">
      <h2 id={`${id}-h`} className="dash-card__title">
        {v?.shift ? t("dashboard.plan_title", { shift }) : t("dashboard.kpi.issued_plan")}
      </h2>
      {v === null || v === undefined ? (
        <p className="fr-muted">{t("dashboard.not_available")}</p>
      ) : (v.plans ?? []).length === 0 ? (
        <p className="fr-muted">{t("dashboard.no_plan")}</p>
      ) : (
        (v.plans ?? []).map((p) => (
          <div key={p.recommendationId} className="plan">
            <ul className="plan__areas">
              {p.areas.map((a) => (
                <li key={a.rankNo}>{t("dashboard.plan_area", { rank: a.rankNo, officers: a.beatOfficers, vehicles: a.vehicles })}</li>
              ))}
            </ul>
            <p className="fr-muted">{t("dashboard.plan_issued_by", { name: p.issuedBy, time: formatTime(p.issuedAt, i18n.language), expires: formatTime(p.expiresAt, i18n.language) })}</p>
          </div>
        ))
      )}
      <p className="kpi-tile__synthetic">{t("common.synthetic")}</p>
    </section>
  );
}
