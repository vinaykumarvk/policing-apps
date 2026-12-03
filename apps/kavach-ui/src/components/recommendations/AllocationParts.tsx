// SCR-011 / SCR-010 shared pieces (LLD FR-014 §8.1 AllocationTable, StationTotals, ReasonsList; D-12 'changed from';
// D-14 risk words). Tables become cards < 48rem through td data-label (CLAUDE.md §7); risk is always a word + value,
// never colour alone. Reason objects are data: rendered as text through reco.reason.<CODE> keys, unknown codes skipped.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { riskWordKey, type Reason } from "../../api/recommendations";
import { intlLocale } from "../../i18n";
import "../../styles/recommendations.css";

export interface AreaRow {
  rankNo: number;
  psCd: string;
  predictedRisk: number;
  beatOfficers: number;
  vehicles: number;
  originalBeatOfficers?: number | null;
  originalVehicles?: number | null;
  reasons: Reason[];
}

export interface StationRow {
  psCd: string;
  availableOfficers: number;
  availableVehicles: number;
  allocatedOfficers: number;
  allocatedVehicles: number;
  isSynthetic: boolean;
}

// local formatter: importing fr011/common here would pull fr011.css ahead of signoff.css through the SCR-010 renderer
// and change the cascade of the shared .filter-chip rules
const formatNumber = (n: number, lang: string): string => new Intl.NumberFormat(intlLocale(lang)).format(n);

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

export function riskText(t: (k: string, o?: Record<string, unknown>) => string, risk: number, lang: string): string {
  return t("reco.risk_level", { level: t(riskWordKey(risk)), value: new Intl.NumberFormat(lang === "te" ? "te-IN" : "en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(risk) });
}

/** One sentence per reason (LLD §4 reason objects; §8.4 keys). */
export function reasonText(t: (k: string, o?: Record<string, unknown>) => string, exists: (k: string) => boolean, r: Reason): string | null {
  const key = `reco.reason.${String(r.code)}`;
  if (!/^[A-Z_]{1,40}$/.test(String(r.code)) || !exists(key)) return null;
  if (r.code === "TOP_CRIME_HEADS") {
    const heads = Array.isArray(r.heads) ? (r.heads as Array<Record<string, unknown>>) : [];
    return t(key, { heads: heads.map((h) => `${String(h.code ?? "")} (${num(h.count)})`).join(", ") });
  }
  if (r.code === "SHIFT_SHARE") return t(key, { percent: Math.round(num(r.share) * 100) });
  return t(key, {
    count: num(r.count),
    lookbackDays: num(r.lookbackDays),
    clusterNo: num(r.clusterNo),
    availableOfficers: num(r.availableOfficers),
    availableVehicles: num(r.availableVehicles),
  });
}

export function ReasonsList({ reasons }: { reasons: Reason[] }): JSX.Element {
  const { t, i18n } = useTranslation();
  const lines = (Array.isArray(reasons) ? reasons : []).map((r) => reasonText(t, (k) => i18n.exists(k), r)).filter((x): x is string => !!x);
  return (
    <ul className="reco-reasons">
      {lines.map((l, i) => (
        <li key={i}>{l}</li>
      ))}
    </ul>
  );
}

function ReasonsToggle({ area }: { area: AreaRow }): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const id = `reco-reasons-${area.rankNo}`;
  return (
    <div className="reco-reasons-wrap">
      <button type="button" className="kv-btn kv-btn--ghost reco-reasons-btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
        {t("reco.reasons")}
        <span className="sr-only">{` ${t("reco.area_rank", { rank: area.rankNo })}`}</span>
      </button>
      <div id={id} hidden={!open}>
        <ReasonsList reasons={area.reasons} />
      </div>
    </div>
  );
}

function Changed({ value, original }: { value: number; original?: number | null }): JSX.Element {
  const { t, i18n } = useTranslation();
  const changed = typeof original === "number" && original !== value;
  return (
    <span className="reco-num">
      <span className="reco-num__value">{formatNumber(value, i18n.language)}</span>
      {changed ? <span className="reco-changed">{t("reco.changed_from", { old: formatNumber(original as number, i18n.language) })}</span> : null}
    </span>
  );
}

/** Ranked areas: rank, station, risk (word + value), officers, vehicles (+ 'changed from'), reasons. */
export function AllocationTable({ areas, stationName }: { areas: AreaRow[]; stationName?: (psCd: string) => string }): JSX.Element {
  const { t, i18n } = useTranslation();
  const name = stationName ?? ((ps: string) => ps);
  const sorted = [...areas].sort((a, b) => a.rankNo - b.rankNo);
  return (
    <table className="fr-table reco-table" data-testid="reco-allocation">
      <caption className="sr-only">{t("reco.allocation")}</caption>
      <thead>
        <tr>
          <th scope="col">{t("reco.rank")}</th>
          <th scope="col">{t("reco.station")}</th>
          <th scope="col">{t("reco.risk")}</th>
          <th scope="col">{t("reco.officers")}</th>
          <th scope="col">{t("reco.vehicles")}</th>
          <th scope="col">{t("reco.reasons")}</th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((a) => (
          <tr key={a.rankNo} data-rank={a.rankNo}>
            <td data-label={t("reco.rank")} className="reco-table__rank">
              {t("reco.area_rank", { rank: a.rankNo })}
            </td>
            <td data-label={t("reco.station")} lang="en">
              {name(a.psCd)}
            </td>
            <td data-label={t("reco.risk")}>
              <span className={`reco-risk reco-risk--${riskWordKey(a.predictedRisk).slice(10)}`}>{riskText(t, a.predictedRisk, i18n.language)}</span>
            </td>
            <td data-label={t("reco.officers")}>
              <Changed value={a.beatOfficers} original={a.originalBeatOfficers} />
            </td>
            <td data-label={t("reco.vehicles")}>
              <Changed value={a.vehicles} original={a.originalVehicles} />
            </td>
            <td data-label={t("reco.reasons")}>{Array.isArray(a.reasons) && a.reasons.length > 0 ? <ReasonsToggle area={a} /> : null}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Per-station 'x of y available' for officers and vehicles; synthetic strength labelled (FR-014 O-2, BR-G1). */
export function StationTotals({ stations, stationName }: { stations: StationRow[]; stationName?: (psCd: string) => string }): JSX.Element {
  const { t, i18n } = useTranslation();
  const name = stationName ?? ((ps: string) => ps);
  const f = (n: number) => formatNumber(n, i18n.language);
  return (
    <ul className="reco-totals" data-testid="reco-totals">
      {stations.map((s) => (
        <li key={s.psCd} className="reco-totals__item">
          <span className="reco-totals__station" lang="en">
            {name(s.psCd)}
          </span>
          <span>{t("reco.totals_officers", { value: t("reco.strength_used", { used: f(s.allocatedOfficers), available: f(s.availableOfficers) }) })}</span>
          <span>{t("reco.totals_vehicles", { value: t("reco.strength_used", { used: f(s.allocatedVehicles), available: f(s.availableVehicles) }) })}</span>
          {s.isSynthetic ? <span className="reco-synthetic-strength">{t("reco.synthetic_strength")}</span> : null}
        </li>
      ))}
    </ul>
  );
}

/** Station rows from a payload / response: `stations[]` snapshot + allocated sums over `areas`. */
export function stationRows(
  areas: AreaRow[],
  stations: Array<Record<string, unknown>> | undefined,
): StationRow[] {
  const sums = new Map<string, { o: number; v: number }>();
  for (const a of areas) {
    const s = sums.get(a.psCd) ?? { o: 0, v: 0 };
    s.o += num(a.beatOfficers);
    s.v += num(a.vehicles);
    sums.set(a.psCd, s);
  }
  const snap = new Map((stations ?? []).map((s) => [String(s.psCd ?? ""), s]));
  const codes = [...new Set([...areas.map((a) => a.psCd), ...snap.keys()])].filter(Boolean).sort();
  return codes.map((ps) => {
    const s = snap.get(ps) ?? {};
    const sum = sums.get(ps) ?? { o: 0, v: 0 };
    return {
      psCd: ps,
      availableOfficers: num(s.availableOfficers ?? s.beatOfficers),
      availableVehicles: num(s.availableVehicles ?? s.vehicles),
      allocatedOfficers: typeof s.allocatedOfficers === "number" ? s.allocatedOfficers : sum.o,
      allocatedVehicles: typeof s.allocatedVehicles === "number" ? s.allocatedVehicles : sum.v,
      isSynthetic: s.isSynthetic !== false,
    };
  });
}
