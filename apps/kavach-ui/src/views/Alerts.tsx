// SCR-007 Alerts (LLD FR-011 §10.3; UX handoff SCR-007; AC-011-2; SM-ALERT; SR-ALERT-RECIPIENT / AMB-16).
// Route #/alerts?status&source&crimeHead&area. Filter chips (aria-pressed), 'More filters' sheet (crime head, area);
// polls GET /alerts every 30 s while visible and online — new items appear only after tapping the 'N new alerts'
// pill (role=status). Every recipient may Acknowledge (OPEN) and Close (OPEN / ACKNOWLEDGED, ConfirmDialog focusing
// Cancel) — D-9 supersedes "Close hidden for CI/SHO". ALERT_STATUS_INVALID → toast + the row is refreshed.
// Offline: cached list with its time, actions disabled, polling paused.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { NetworkError, isSessionEnded, type SessionUser } from "../auth/session";
import { errorMessage } from "../i18n";
import { readCached, writeCached } from "../api/client";
import { acknowledgeAlert, closeAlert, fetchAlerts, type Alert, type AlertFilters, type AlertSource, type AlertStatus } from "../api/alerts";
import { crimeHeadName, fetchCrimeHeads, type CrimeHead } from "../api/crimeHeads";
import { nodeName, withinScope, type HierarchyNode } from "../api/hierarchy";
import {
  CONFIGURER_ROLES,
  ConfirmDialog,
  EmptyState,
  ErrorAlert,
  HierarchyNodePicker,
  Sheet,
  SkeletonBlock,
  StaleDataNotice,
  formatTime,
  hashParams,
  replaceHashParams,
  useNodeNames,
  useToast,
  windowText,
} from "../components/fr011/common";
import "../styles/alerts.css";

const POLL_MS = 30000;
const STATUSES: AlertStatus[] = ["OPEN", "ACKNOWLEDGED", "CLOSED"];
const SOURCES: AlertSource[] = ["RULE", "ANOMALY"];
const AUTO_CLOSE_DAYS = 7;

export interface AlertsProps {
  user: SessionUser;
  online: boolean;
  hash: string;
  onSessionEnded: () => void;
}

function relative(iso: string | null | undefined, lang: string, now: number): string {
  if (!iso) return "";
  const diff = Math.round((new Date(iso).getTime() - now) / 60000);
  const rtf = new Intl.RelativeTimeFormat(lang === "te" ? "te-IN" : "en-IN", { numeric: "auto" });
  if (Math.abs(diff) < 60) return rtf.format(diff, "minute");
  if (Math.abs(diff) < 1440) return rtf.format(Math.round(diff / 60), "hour");
  return rtf.format(Math.round(diff / 1440), "day");
}

export default function Alerts({ user, online, hash, onSessionEnded }: AlertsProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const { toast, show } = useToast();
  const initial = useMemo(() => {
    const p = hashParams(hash);
    const st = p.get("status");
    const src = p.get("source");
    const area = p.get("area");
    return {
      status: (STATUSES as string[]).includes(st ?? "") ? (st as AlertStatus) : src ? "" : "OPEN",
      source: ((SOURCES as string[]).includes(src ?? "") ? (src as AlertSource) : "") as AlertSource | "",
      crimeHead: /^[A-Z]{3}(_[A-Z0-9]{1,4})?$/.test(p.get("crimeHead") ?? "") ? (p.get("crimeHead") as string) : "",
      area: area && withinScope(area, user.scopePaths) ? area : "",
      outOfScope: !!area && !withinScope(area, user.scopePaths),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [filters, setFilters] = useState<AlertFilters>({ status: initial.status as AlertStatus | "", source: initial.source, crimeHead: initial.crimeHead, nodePath: initial.area });
  const [items, setItems] = useState<Alert[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [pending, setPending] = useState<Alert[]>([]);
  const [heads, setHeads] = useState<CrimeHead[]>([]);
  const [moreOpen, setMoreOpen] = useState(false);
  const [confirm, setConfirm] = useState<Alert | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [areaNode, setAreaNode] = useState<HierarchyNode | null>(null);
  const now = Date.now();
  const seq = useRef(0);
  const cacheKey = `alerts.${filters.status}.${filters.source}.${filters.crimeHead}.${filters.nodePath}`;
  const names = useNodeNames(useMemo(() => items.map((a) => a.nodePath), [items]));

  useEffect(() => {
    if (initial.outOfScope) show(t("errors.out_of_scope"), "error");
    fetchCrimeHeads().then(setHeads, () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const firstUrl = useRef(true);
  useEffect(() => {
    const untouched = firstUrl.current && !hashParams(window.location.hash).toString();
    firstUrl.current = false;
    if (!untouched) replaceHashParams("alerts", { status: filters.status, source: filters.source, crimeHead: filters.crimeHead, area: filters.nodePath });
  }, [filters]);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setStatus("loading");
    setPending([]);
    try {
      const page = await fetchAlerts(filters);
      if (mine !== seq.current) return;
      setItems(page.items ?? []);
      setNext(page.nextCursor ?? null);
      setCachedAt(null);
      setStatus("ready");
      writeCached(user.username, cacheKey, page);
    } catch (err) {
      if (mine !== seq.current) return;
      if (isSessionEnded(err)) return onSessionEnded();
      const cached = readCached<{ items: Alert[]; nextCursor?: string | null }>(user.username, cacheKey);
      if (err instanceof NetworkError && cached) {
        setItems(cached.data.items);
        setNext(null);
        setCachedAt(cached.at);
        setStatus("ready");
        return;
      }
      if ((err as { code?: string }).code === "OUT_OF_SCOPE") {
        show(t("errors.out_of_scope"), "error");
        setFilters((f) => ({ ...f, nodePath: "" }));
        return;
      }
      setStatus("error");
    }
  }, [filters, cacheKey, user.username, onSessionEnded, show, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // poll: new alerts are offered through the pill, never auto-inserted
  useEffect(() => {
    if (!online) return undefined;
    const h = window.setInterval(async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const page = await fetchAlerts(filters);
        setItems((cur) => {
          const known = new Set(cur.map((a) => a.alertId));
          const fresh = page.items ?? [];
          setPending(fresh.filter((a) => !known.has(a.alertId)));
          return cur.map((a) => fresh.find((b) => b.alertId === a.alertId) ?? a);
        });
      } catch (err) {
        if (isSessionEnded(err)) onSessionEnded();
      }
    }, POLL_MS);
    return () => window.clearInterval(h);
  }, [online, filters, onSessionEnded]);

  const loadMore = async () => {
    if (!next) return;
    try {
      const page = await fetchAlerts(filters, next);
      setItems((cur) => [...cur, ...page.items.filter((a) => !cur.some((c) => c.alertId === a.alertId))]);
      setNext(page.nextCursor ?? null);
    } catch (err) {
      if (isSessionEnded(err)) return onSessionEnded();
      show(err instanceof NetworkError ? t("common.network_error") : errorMessage((err as { code?: string }).code, "errors.internal_error"), "error");
    }
  };

  const act = async (a: Alert, kind: "ack" | "close") => {
    setBusy(a.alertId);
    try {
      const updated = kind === "ack" ? await acknowledgeAlert(a.alertId) : await closeAlert(a.alertId);
      setItems((cur) => cur.map((x) => (x.alertId === a.alertId ? { ...x, ...updated } : x)));
      show(t(kind === "ack" ? "alerts.acknowledged" : "alerts.closed"));
    } catch (err) {
      if (isSessionEnded(err)) return onSessionEnded();
      const code = (err as { code?: string }).code;
      show(err instanceof NetworkError ? t("common.network_error") : errorMessage(code, "errors.internal_error"), "error");
      if (code === "ALERT_STATUS_INVALID" || code === "NOT_FOUND") void load();
    } finally {
      setBusy(null);
    }
  };

  const setStatusFilter = (s: AlertStatus) => setFilters((f) => ({ ...f, status: f.status === s ? "" : s }));
  const setSourceFilter = (s: AlertSource) => setFilters((f) => ({ ...f, source: f.source === s ? "" : s }));
  const filtered = !!(filters.crimeHead || filters.nodePath || filters.source || filters.status !== "OPEN");
  const countOf = (pred: (a: Alert) => boolean) => items.filter(pred).length;

  const title = (a: Alert) =>
    a.source === "ANOMALY"
      ? t("alerts.anomaly_title", { crimeHead: crimeHeadName(a.crimeHeadCd, heads, i18n.language), station: nodeName(names.get(a.nodePath), i18n.language, a.nodePath) })
      : a.ruleName || t("alerts.rule_alert");

  return (
    <div className="alerts-page">
      <div className="fr-filters" role="group" aria-label={t("alerts.filters")}>
        {STATUSES.map((s) => (
          <button key={s} type="button" className="filter-chip" aria-pressed={filters.status === s} onClick={() => setStatusFilter(s)}>
            {t(`alerts.status_${s.toLowerCase()}`)}
            {filters.status === s && status === "ready" ? <span className="filter-chip__count">{` (${countOf((a) => a.status === s)})`}</span> : null}
          </button>
        ))}
        {SOURCES.map((s) => (
          <button key={s} type="button" className="filter-chip" aria-pressed={filters.source === s} onClick={() => setSourceFilter(s)}>
            {t(`alerts.source_${s.toLowerCase()}`)}
          </button>
        ))}
        <button type="button" className="filter-chip" aria-haspopup="dialog" aria-expanded={moreOpen} onClick={() => setMoreOpen(true)}>
          {t("alerts.more_filters")}
        </button>
        {user.roles.some((r) => CONFIGURER_ROLES.includes(r)) ? (
          <a className="kv-btn kv-btn--ghost fr-btn" href="#/alert-rules">
            {t("alerts.manage_rules")}
          </a>
        ) : null}
      </div>
      {cachedAt ? <StaleDataNotice kind="offline" time={formatTime(cachedAt, i18n.language)} /> : null}
      <div role="status" className="alerts-pill-region">
        {pending.length > 0 ? (
          <button
            type="button"
            className="alerts-pill"
            onClick={() => {
              setItems((cur) => [...pending, ...cur]);
              setPending([]);
            }}
          >
            {t("alerts.new_alerts", { count: pending.length })}
          </button>
        ) : null}
      </div>
      {status === "loading" ? <SkeletonBlock lines={4} /> : null}
      {status === "error" ? <ErrorAlert message={t("alerts.load_error")} onRetry={() => void load()} /> : null}
      {status === "ready" && items.length === 0 ? (
        <EmptyState
          title={t("alerts.empty_title")}
          body={t("alerts.empty_body")}
          action={
            filtered ? (
              <button type="button" className="kv-btn kv-btn--secondary fr-btn" onClick={() => setFilters({ status: "OPEN", source: "", crimeHead: "", nodePath: "" })}>
                {t("alerts.clear_filters")}
              </button>
            ) : undefined
          }
        />
      ) : null}
      {status === "ready" && items.length > 0 ? (
        <ul className="alert-list">
          {items.map((a) => {
            const area = nodeName(names.get(a.nodePath), i18n.language, a.nodePath);
            const disabled = !online || busy === a.alertId;
            return (
              <li key={a.alertId} className={`alert-card alert-card--${a.status.toLowerCase()}`} data-alert-id={a.alertId}>
                <div className="alert-card__head">
                  <h3 className="alert-card__title">{title(a)}</h3>
                  <span className={`status-badge status-badge--${a.status.toLowerCase()}`}>{t(`alerts.status_${a.status.toLowerCase()}`)}</span>
                  {a.source === "ANOMALY" ? <span className="status-badge status-badge--anomaly">{t("alerts.source_anomaly")}</span> : null}
                </div>
                {a.observedCount !== null && a.observedCount !== undefined ? (
                  <p className="alert-card__line">
                    {a.ruleThreshold
                      ? t("alerts.observed", { observed: a.observedCount, threshold: a.ruleThreshold, window: windowText(a.ruleWindowMinutes, t) })
                      : t("alerts.observed_anomaly", { observed: a.observedCount })}
                  </p>
                ) : null}
                <dl className="alert-card__meta">
                  <div>
                    <dt>{t("alerts.area")}</dt>
                    <dd>{area}</dd>
                  </div>
                  {a.crimeHeadCd ? (
                    <div>
                      <dt>{t("dashboard.crime_head")}</dt>
                      <dd>{crimeHeadName(a.crimeHeadCd, heads, i18n.language)}</dd>
                    </div>
                  ) : null}
                </dl>
                <p className="alert-card__line fr-muted">{t("alerts.raised", { relative: relative(a.raisedAt, i18n.language, now), time: formatTime(a.raisedAt, i18n.language) })}</p>
                {a.acknowledgedBy ? (
                  <p className="alert-card__line fr-muted">
                    {t("alerts.acknowledged_by", { name: a.acknowledgedBy === user.username ? t("alerts.you") : a.acknowledgedBy, relative: relative(a.acknowledgedAt, i18n.language, now) })}
                  </p>
                ) : null}
                {a.status === "CLOSED" ? (
                  <p className="alert-card__line fr-muted">
                    {a.closedBy === "system"
                      ? t("alerts.auto_closed", { days: AUTO_CLOSE_DAYS })
                      : t("alerts.closed_by", { name: a.closedBy === user.username ? t("alerts.you") : a.closedBy ?? "", relative: relative(a.closedAt, i18n.language, now) })}
                  </p>
                ) : null}
                <div className="alert-card__actions">
                  {a.status === "OPEN" ? (
                    <button type="button" className="kv-btn kv-btn--primary fr-btn alert-card__action" disabled={disabled} onClick={() => void act(a, "ack")}>
                      {t("alerts.acknowledge")}
                    </button>
                  ) : null}
                  <a className="kv-btn kv-btn--secondary fr-btn alert-card__action" href={`#/map?area=${encodeURIComponent(a.nodePath)}&layers=incidents,hotspots_dbscan`}>
                    {t("alerts.view_on_map")}
                  </a>
                  {a.status !== "CLOSED" ? (
                    <button type="button" className="kv-btn kv-btn--ghost fr-btn alert-card__action" disabled={disabled} onClick={() => setConfirm(a)}>
                      {t("alerts.close")}
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {status === "ready" && next ? (
        <button type="button" className="kv-btn kv-btn--secondary fr-btn" onClick={() => void loadMore()}>
          {t("common.load_more")}
        </button>
      ) : null}
      {moreOpen ? (
        <Sheet title={t("alerts.more_filters")} onClose={() => setMoreOpen(false)}>
          <div className="fr-field">
            <label className="fr-field__label" htmlFor="alerts-head">
              {t("dashboard.crime_head")}
            </label>
            <select id="alerts-head" className="fr-input fr-select" value={filters.crimeHead ?? ""} onChange={(e) => setFilters((f) => ({ ...f, crimeHead: e.target.value }))}>
              <option value="">{t("alerts.all_heads")}</option>
              {heads
                .filter((h) => !h.parentCode)
                .map((h) => (
                  <option key={h.code} value={h.code}>
                    {i18n.language === "te" ? h.nameTe || h.nameEn : h.nameEn}
                  </option>
                ))}
            </select>
          </div>
          <div className="fr-field">
            <p className="fr-field__label">{t("alerts.area")}</p>
            <HierarchyNodePicker
              label={t("alerts.area")}
              value={areaNode ?? (filters.nodePath ? { nodePath: filters.nodePath, level: "STATE", code: "", nameEn: filters.nodePath, nameTe: filters.nodePath } : { nodePath: "", level: "STATE", code: "", nameEn: t("alerts.all_areas"), nameTe: t("alerts.all_areas") })}
              under={null}
              onChange={(n) => {
                setAreaNode(n);
                setFilters((f) => ({ ...f, nodePath: n.nodePath }));
              }}
            />
          </div>
          <button
            type="button"
            className="kv-btn kv-btn--secondary fr-btn"
            onClick={() => {
              setAreaNode(null);
              setFilters({ status: "OPEN", source: "", crimeHead: "", nodePath: "" });
              setMoreOpen(false);
            }}
          >
            {t("alerts.clear_filters")}
          </button>
        </Sheet>
      ) : null}
      {confirm ? (
        <ConfirmDialog
          title={t("alerts.close_confirm_title")}
          body={t("alerts.close_confirm_body", { area: nodeName(names.get(confirm.nodePath), i18n.language, confirm.nodePath) })}
          confirmLabel={t("alerts.close")}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const a = confirm;
            setConfirm(null);
            void act(a, "close");
          }}
        />
      ) : null}
      {toast}
    </div>
  );
}
