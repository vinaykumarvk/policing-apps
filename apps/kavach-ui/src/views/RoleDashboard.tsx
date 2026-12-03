// SCR-008 Role dashboard (LLD FR-011 §10.4; UX handoff SCR-008; AC-011-3; CAV-002). Route #/dashboard?level&node&from&to.
// Defaults: node = the posting with the longest path, its level (COMMISSIONERATE shown as RANGE), last 30 days (IST).
// Tiles render in the response order (= KPI_SETS order); ISSUED_PLAN is the patrol-plan card (first on the station
// dashboard). Clickable tiles are buttons that drill to the screen of section 7; null values show 'Not available'.
// Below: trend + forecast (recharts, text summary, table toggle), crime-head mix, unusual station-weeks.
// Offline: the cached dashboard with its time. A URL node outside the caller's scope resets to the own node + toast.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { NetworkError, isSessionEnded, type SessionUser } from "../auth/session";
import { readCached, writeCached } from "../api/client";
import { dashboardLevelOf, fetchDashboard, istDate, type Dashboard, type DashboardLevel, type KpiTile as Tile } from "../api/dashboards";
import { fetchCrimeHeads, type CrimeHead } from "../api/crimeHeads";
import { homeNode, nodeName, resolveNode, withinScope, type HierarchyNode } from "../api/hierarchy";
import {
  ErrorAlert,
  HierarchyNodePicker,
  Sheet,
  StaleDataNotice,
  SyntheticDataBadge,
  WINDOWS,
  formatTime,
  hashParams,
  replaceHashParams,
  useReducedMotion,
  useToast,
} from "../components/fr011/common";
import { AnomalyList, CrimeMixCard, IssuedPlanCard, KpiTile, TrendChart } from "../components/fr011/DashboardCards";
import "../styles/dashboard.css";

/** Level of a node from its path segment (ap / rng_ cpt_ / dst_ / sdv_ / cir_ / ps_) — the server checks it again. */
export function pathLevel(path: string): DashboardLevel | null {
  const last = path.split(".").pop() ?? "";
  if (path === "ap") return "STATE";
  if (/^(rng|cpt)_/.test(last)) return "RANGE";
  if (/^dst_/.test(last)) return "DISTRICT";
  if (/^sdv_/.test(last)) return "SUB_DIVISION";
  if (/^cir_/.test(last)) return "CIRCLE";
  if (/^ps_/.test(last)) return "POLICE_STATION";
  return null;
}

const DAY = 86400000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

export interface RoleDashboardProps {
  user: SessionUser;
  online: boolean;
  hash: string;
  onSessionEnded: () => void;
}

export default function RoleDashboard({ user, online, hash, onSessionEnded }: RoleDashboardProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const { toast, show } = useToast();
  const reducedMotion = useReducedMotion();
  const own = useMemo(() => homeNode(user) ?? "ap", [user]);
  const initial = useMemo(() => {
    const p = hashParams(hash);
    const node = p.get("node");
    const today = istDate(new Date());
    const to = ISO_DATE.test(p.get("to") ?? "") ? (p.get("to") as string) : today;
    const from = ISO_DATE.test(p.get("from") ?? "") ? (p.get("from") as string) : addDays(to, -29);
    return { node: node && withinScope(node, user.scopePaths) ? node : own, outOfScope: !!node && !withinScope(node, user.scopePaths), from, to };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [node, setNode] = useState(initial.node);
  const [nodeRef, setNodeRef] = useState<HierarchyNode | null>(null);
  const [period, setPeriod] = useState({ from: initial.from, to: initial.to });
  const [data, setData] = useState<Dashboard | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [heads, setHeads] = useState<CrimeHead[]>([]);
  const [periodOpen, setPeriodOpen] = useState(false);
  const [draft, setDraft] = useState(period);
  const [periodError, setPeriodError] = useState<string | null>(null);
  const [announce, setAnnounce] = useState("");
  const first = useRef(true);

  const level: DashboardLevel | null = dashboardLevelOf(nodeRef?.level) ?? pathLevel(node);
  const days = Math.round((Date.parse(period.to) - Date.parse(period.from)) / DAY) + 1;
  const nodeLabel = nodeName(nodeRef, lang, node);
  const otherLabel = nodeRef ? (lang === "te" ? nodeRef.nameEn : nodeRef.nameTe) : "";

  useEffect(() => {
    if (initial.outOfScope) show(t("errors.out_of_scope"), "error");
    fetchCrimeHeads().then(setHeads, () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let live = true;
    resolveNode(node).then(
      (n) => live && setNodeRef(n),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [node]);

  // the URL carries the view only once it differs from the defaults (own node, last 30 days) or came with parameters
  useEffect(() => {
    const isDefault = node === own && period.from === initial.from && period.to === initial.to && !hashParams(window.location.hash).toString();
    if (!isDefault) replaceHashParams("dashboard", { level: level ?? "", node, from: period.from, to: period.to });
  }, [level, node, period, own, initial]);

  const load = useCallback(async () => {
    if (!level) {
      setStatus("error");
      return;
    }
    const key = `dashboard.${level}.${node}.${period.from}.${period.to}`;
    setStatus((s) => (s === "ready" ? s : "loading"));
    try {
      const d = await fetchDashboard(level, node, period.from, period.to);
      setData(d);
      setCachedAt(null);
      setStatus("ready");
      writeCached(user.username, key, d);
      if (!first.current) setAnnounce(t("dashboard.updated", { node: nodeLabel, period: t("dashboard.period_value", { from: period.from, to: period.to }) }));
      first.current = false;
    } catch (err) {
      if (isSessionEnded(err)) return onSessionEnded();
      const cached = readCached<Dashboard>(user.username, key);
      if (err instanceof NetworkError && cached) {
        setData(cached.data);
        setCachedAt(cached.at);
        setStatus("ready");
        return;
      }
      if ((err as { code?: string }).code === "OUT_OF_SCOPE") {
        show(t("errors.out_of_scope"), "error");
        setNode(own);
        return;
      }
      setStatus("error");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level, node, period, user.username, onSessionEnded]);

  useEffect(() => {
    void load();
  }, [load]);

  const mapWindow = WINDOWS.find((w) => w >= days) ?? 365;
  const go = (h: string) => {
    window.location.hash = h;
  };
  const enc = encodeURIComponent;
  const drillOf = (tile: Tile): (() => void) | undefined => {
    switch (tile.kpi) {
      case "FIR_COUNT":
        return () => go(`#/map?area=${enc(node)}&window=${mapWindow}&layers=incidents,hotspots_dbscan`);
      case "HOTSPOTS_ACTIVE":
        return () => go(`#/map?area=${enc(node)}&window=30&layers=hotspots_dbscan`);
      case "GEO_UNRESOLVED":
        return () => go(`#/map?area=${enc(node)}&window=${mapWindow}&dq=1`);
      case "OPEN_ALERTS":
        return () => go(`#/alerts?status=OPEN&area=${enc(node)}`);
      case "ANOMALIES":
        return () => go(`#/alerts?source=ANOMALY&area=${enc(node)}`);
      case "PENDING_SIGNOFFS":
        return () => go("#/signoff");
      case "RECO_STATUS":
        return () => go(`#/recommendations?district=${enc(node)}`);
      case "PENDENCY_60":
      case "PENDENCY_90":
        return () => go(`#/query?q=${enc(t(tile.kpi === "PENDENCY_60" ? "dashboard.ask_pendency_60" : "dashboard.ask_pendency_90", { node: nodeLabel }))}`);
      default:
        return undefined;
    }
  };

  const tiles = data?.tiles ?? [];
  const plan = tiles.find((x) => x.kpi === "ISSUED_PLAN");
  const planFirst = tiles[0]?.kpi === "ISSUED_PLAN";
  // ISSUED_PLAN is the patrol-plan card: above the grid when it leads (station), else in its place spanning the row
  const gridTiles = planFirst ? tiles.filter((x) => x.kpi !== "ISSUED_PLAN") : tiles;
  const forecastTile = tiles.find((x) => x.kpi === "FORECAST_4W")?.value as { crimeHead?: string } | null | undefined;
  const mixTile = tiles.find((x) => x.kpi === "CRIME_HEAD_MIX");
  const mixTop = (mixTile?.value as { items?: Array<{ code: string }> } | null | undefined)?.items?.[0]?.code;
  const defaultHead = forecastTile?.crimeHead ?? (mixTop ? mixTop.split("_")[0] : null) ?? heads.find((h) => !h.parentCode)?.code ?? null;

  const applyPeriod = () => {
    const ok = ISO_DATE.test(draft.from) && ISO_DATE.test(draft.to) && draft.from <= draft.to && (Date.parse(draft.to) - Date.parse(draft.from)) / DAY <= 365;
    if (!ok) {
      setPeriodError(t("dashboard.validation_period"));
      return;
    }
    setPeriodError(null);
    setPeriod(draft);
    setPeriodOpen(false);
  };

  return (
    <div className="role-dashboard">
      <header className="dash-header">
        <div className="dash-header__node">
          <p className="dash-header__name">{nodeLabel}</p>
          {otherLabel && otherLabel !== nodeLabel ? (
            <p className="dash-header__other" lang={lang === "te" ? "en" : "te"}>
              {otherLabel}
            </p>
          ) : null}
          <p className="fr-muted">{level ? t(`dashboard.level.${level}`) : ""}</p>
        </div>
        <SyntheticDataBadge />
        <div className="dash-header__actions">
          <button
            type="button"
            className="kv-btn kv-btn--secondary fr-btn"
            aria-haspopup="dialog"
            aria-expanded={periodOpen}
            onClick={() => {
              setDraft(period);
              setPeriodError(null);
              setPeriodOpen(true);
            }}
          >
            {t("dashboard.period")}
            {": "}
            {t("dashboard.period_value", { from: formatTime(`${period.from}T00:00:00+05:30`, lang, { dateStyle: "medium" }), to: formatTime(`${period.to}T00:00:00+05:30`, lang, { dateStyle: "medium" }) })}
          </button>
          {level !== "POLICE_STATION" ? (
            <HierarchyNodePicker label={t("dashboard.change_node")} value={nodeRef} under={node} onChange={(n) => (withinScope(n.nodePath, user.scopePaths) ? setNode(n.nodePath) : show(t("errors.out_of_scope"), "error"))} />
          ) : null}
          {node !== own ? (
            <button type="button" className="kv-btn kv-btn--ghost fr-btn" onClick={() => setNode(own)}>
              {t("dashboard.back_to_own", { node: t("dashboard.own_unit") })}
            </button>
          ) : null}
        </div>
      </header>
      <p className="sr-only" role="status" aria-live="polite">
        {announce}
      </p>
      {cachedAt ? <StaleDataNotice kind="offline" time={formatTime(cachedAt, lang)} /> : null}
      {!online && !cachedAt && status !== "ready" ? <p className="fr-muted">{t("dashboard.offline_limited")}</p> : null}
      {plan && planFirst ? <IssuedPlanCard tile={plan} /> : null}
      {status === "error" ? <ErrorAlert message={t("dashboard.load_error")} onRetry={() => void load()} /> : null}
      {status === "loading" ? (
        <div className="kpi-grid" aria-busy="true">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="kpi-tile kpi-tile--skeleton" aria-hidden="true" />
          ))}
        </div>
      ) : null}
      {status === "ready" ? (
        <div className="kpi-grid">
          {gridTiles.map((tile) =>
            tile.kpi === "ISSUED_PLAN" ? <IssuedPlanCard key={tile.kpi} tile={tile} /> : <KpiTile key={tile.kpi} tile={tile} days={days} heads={heads} lang={lang} t={t} onDrill={drillOf(tile)} />,
          )}
        </div>
      ) : null}
      {status === "ready" && data?.provenance?.computedAt ? <p className="fr-muted">{t("dashboard.data_as_of", { time: formatTime(data.provenance.computedAt, lang) })}</p> : null}
      <div className="dash-cards">
        <TrendChart key={node} nodePath={node} heads={heads} defaultHead={defaultHead} reducedMotion={reducedMotion} onSessionEnded={onSessionEnded} />
        <CrimeMixCard tile={mixTile} heads={heads} />
        <AnomalyList nodePath={node} heads={heads} onSessionEnded={onSessionEnded} />
      </div>
      {periodOpen ? (
        <Sheet
          title={t("dashboard.period")}
          onClose={() => setPeriodOpen(false)}
          footer={
            <>
              <button type="button" className="kv-btn kv-btn--secondary fr-btn" onClick={() => setPeriodOpen(false)}>
                {t("common.cancel")}
              </button>
              <button type="button" className="kv-btn kv-btn--primary fr-btn" onClick={applyPeriod}>
                {t("dashboard.apply")}
              </button>
            </>
          }
        >
          <div className="fr-field">
            <label className="fr-field__label" htmlFor="dash-from">
              {t("dashboard.from")}
            </label>
            <input id="dash-from" className="fr-input" type="date" value={draft.from} onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))} />
          </div>
          <div className="fr-field">
            <label className="fr-field__label" htmlFor="dash-to">
              {t("dashboard.to")}
            </label>
            <input id="dash-to" className="fr-input" type="date" value={draft.to} onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))} />
          </div>
          {periodError ? (
            <p className="fr-field__error" role="alert">
              {periodError}
            </p>
          ) : null}
        </Sheet>
      ) : null}
      {toast}
    </div>
  );
}
