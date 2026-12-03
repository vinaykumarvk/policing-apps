// SCR-009 Sign-off queue (cross-app) + SCR-010 detail pane (LLD FR-012 §9; UX handoff SCR-009/SCR-010).
// Routes: #/signoff (queue) and #/signoff/<app>/<outputId> (detail: full page < 48rem, right pane ≥ 48rem).
//   - GET /api/v1/signoff/queue merges the four apps; unavailable apps get a warning banner (role=status) with a
//     Retry that refetches that source only; the empty state keeps the banners (AT-FR012-32).
//   - Cards sorted by expiry (soonest first), then age; view-only reasons from isSignableBy (advisory, server decides).
//   - Polls every 60 s while visible and online; cached per user (sessionStorage) and shown with its time offline.
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { isSignableBy, type IneligibleReason } from "@puda/ai-signoff/eligibility";
import { NetworkError, isSessionEnded, type SessionUser } from "../auth/session";
import { intlLocale } from "../i18n";
import { APP_IDS, fetchQueue, readCached, writeCached, type AiOutput, type AppId, type QueueSource, type SignoffQueue } from "../api/signoff";
import { QueueList } from "../components/signoff/QueueList";
import { SignoffDetail } from "../components/signoff/SignoffDetail";
import { useMinuteClock } from "../components/signoff/QueueCard";
import "../styles/signoff.css";

const OUTPUT_TYPES = ["RISK_FLAG", "SUSPECT_LINK", "PATROL_RECOMMENDATION", "LEGAL_SECTION_SUGGESTION", "DRAFTED_DOCUMENT", "ESCALATION"];
const POLL_MS = 60000;

export function parseSignoffHash(hash: string): { app: AppId; outputId: string } | null {
  const m = /^#\/signoff\/(kavach|dopams|forensic|social-media)\/([0-9a-fA-F-]{36})\/?$/.exec(hash);
  return m ? { app: m[1] as AppId, outputId: m[2] } : null;
}

function sortItems(items: AiOutput[]): AiOutput[] {
  const exp = (i: AiOutput) => (i.expiresAt ? new Date(i.expiresAt).getTime() : Number.POSITIVE_INFINITY);
  return [...items].sort((a, b) => exp(a) - exp(b) || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() || a.outputId.localeCompare(b.outputId));
}

interface Filters {
  app: AppId | "all";
  outputType: string;
  nodePath: string;
}

export interface SignOffQueueProps {
  user: SessionUser;
  online: boolean;
  hash: string;
  headingRef: RefObject<HTMLHeadingElement>;
  onSessionEnded: () => void;
}

export default function SignOffQueue({ user, online, hash, headingRef, onSessionEnded }: SignOffQueueProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const now = useMinuteClock();
  const [filters, setFilters] = useState<Filters>({ app: "all", outputType: "", nodePath: "" });
  const [data, setData] = useState<SignoffQueue | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pages, setPages] = useState(1);
  const selected = parseSignoffHash(hash);
  const cacheKey = `signoff.queue.${filters.app}.${filters.outputType}.${filters.nodePath}`;
  const seq = useRef(0);

  const params = useCallback(
    (f: Filters) => ({ ...(f.app !== "all" ? { app: f.app } : {}), ...(f.outputType ? { outputType: f.outputType } : {}), ...(f.nodePath ? { nodePath: f.nodePath } : {}) }),
    [],
  );

  const load = useCallback(
    async (f: Filters, quiet = false) => {
      const mine = ++seq.current;
      if (!quiet) setStatus((s) => (s === "ready" ? s : "loading"));
      try {
        const q = await fetchQueue(params(f));
        if (mine !== seq.current) return;
        setData(q);
        setPages(1);
        setCachedAt(null);
        setStatus("ready");
        writeCached(user.username, `signoff.queue.${f.app}.${f.outputType}.${f.nodePath}`, q);
      } catch (err) {
        if (mine !== seq.current) return;
        if (isSessionEnded(err)) return onSessionEnded();
        const cached = readCached<SignoffQueue>(user.username, `signoff.queue.${f.app}.${f.outputType}.${f.nodePath}`);
        if (err instanceof NetworkError && cached) {
          setData(cached.data);
          setCachedAt(cached.at);
          setStatus("ready");
        } else if (!quiet) setStatus("error");
      }
    },
    [params, user.username, onSessionEnded],
  );

  // initial load / filter change (offline: the cached list with its time)
  useEffect(() => {
    if (!online) {
      const cached = readCached<SignoffQueue>(user.username, cacheKey);
      if (cached) {
        setData(cached.data);
        setCachedAt(cached.at);
        setStatus("ready");
        return;
      }
    }
    void load(filters);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters]);

  // poll every 60 s while visible and online (first page only, never while more pages are loaded)
  useEffect(() => {
    if (!online) return undefined;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible" && pages === 1) void load(filters, true);
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [online, filters, pages, load]);

  // offline → online: refresh the cached list
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) void load(filters, true);
    wasOnline.current = online;
  }, [online, filters, load]);

  const loadMore = async () => {
    if (!data?.nextCursor) return;
    setLoadingMore(true);
    try {
      const q = await fetchQueue({ ...params(filters), cursor: data.nextCursor });
      setData({ items: [...data.items, ...q.items], sources: q.sources, nextCursor: q.nextCursor ?? null });
      setPages((n) => n + 1);
    } catch (err) {
      if (isSessionEnded(err)) onSessionEnded();
    } finally {
      setLoadingMore(false);
    }
  };

  /** Retry of one unavailable source: refetch that app only and merge it in. */
  const retrySource = async (app: AppId) => {
    try {
      const q = await fetchQueue({ ...params(filters), app });
      setData((d) => {
        if (!d) return q;
        const src = q.sources.find((s) => s.app === app) ?? { app, available: true };
        return {
          items: [...d.items.filter((i) => i.app !== app), ...q.items],
          sources: d.sources.map((s) => (s.app === app ? src : s)),
          nextCursor: d.nextCursor ?? null,
        };
      });
    } catch (err) {
      if (isSessionEnded(err)) onSessionEnded();
    }
  };

  const onItemChanged = useCallback((item: AiOutput) => {
    setData((d) => (d ? { ...d, items: d.items.map((i) => (i.app === item.app && i.outputId === item.outputId ? { ...i, ...item } : i)) } : d));
  }, []);

  const items = useMemo(() => sortItems(data?.items ?? []), [data]);
  const reasonOf = useCallback(
    (item: AiOutput): IneligibleReason | null => {
      const r = isSignableBy(
        { username: user.username, postings: user.postings ?? [] },
        { requestedBy: item.requestedBy, nodePath: item.nodePath, minRankLevel: item.minRankLevel ?? 1, status: item.status, expiresAt: item.expiresAt ?? null },
        now,
      );
      return r.signable ? null : r.reason;
    },
    [user.username, user.postings, now],
  );

  const nextHref = useMemo(() => {
    if (!selected) return null;
    const idx = items.findIndex((i) => i.app === selected.app && i.outputId === selected.outputId);
    const rest = idx >= 0 ? items.slice(idx + 1) : items.filter((i) => i.outputId !== selected.outputId);
    const next = rest.find((i) => reasonOf(i) === null) ?? rest[0];
    return next ? `#/signoff/${next.app}/${next.outputId}` : null;
  }, [items, selected, reasonOf]);

  const unavailable: QueueSource[] = (data?.sources ?? []).filter((s) => !s.available);
  const countFor = (app: AppId) => items.filter((i) => i.app === app).length;
  const setFilter = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));
  const cachedTime = cachedAt ? new Intl.DateTimeFormat(intlLocale(i18n.language), { timeStyle: "short" }).format(new Date(cachedAt)) : null;

  return (
    <div className="kv-page signoff-page">
      <div className="signoff-page__header">
        <h1 ref={headingRef} tabIndex={-1} className="kv-page__title">
          {t("queue.title")}
        </h1>
        {status === "ready" ? (
          <p className="signoff-count" aria-live="polite">
            {t("queue.count", { count: items.length })}
          </p>
        ) : null}
      </div>
      <div className={`signoff-layout${selected ? " signoff-layout--detail" : ""}`}>
        <div className="signoff-layout__list">
          <div className="filter-chips" role="group" aria-label={t("queue.filter_app")}>
            <button type="button" className="filter-chip" aria-pressed={filters.app === "all"} onClick={() => setFilter({ app: "all" })}>
              {t("queue.filter_all")}
              {status === "ready" && filters.app === "all" ? <span className="filter-chip__count">{items.length}</span> : null}
            </button>
            {APP_IDS.map((app) => {
              const src = data?.sources.find((s) => s.app === app);
              return (
                <button key={app} type="button" className="filter-chip" aria-pressed={filters.app === app} onClick={() => setFilter({ app })}>
                  {t(`queue.app.${app}`)}
                  {src && !src.available ? (
                    <span className="filter-chip__unavailable">{t("queue.unavailable")}</span>
                  ) : status === "ready" && src ? (
                    <span className="filter-chip__count">{countFor(app)}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
          <div className="signoff-filters">
            <label className="signoff-field">
              <span className="signoff-field__label">{t("queue.filter_type")}</span>
              <select className="signoff-select" value={filters.outputType} onChange={(e) => setFilter({ outputType: e.target.value })}>
                <option value="">{t("queue.filter_type_all")}</option>
                {OUTPUT_TYPES.map((ty) => (
                  <option key={ty} value={ty}>
                    {t(`output_type.${ty}`)}
                  </option>
                ))}
              </select>
            </label>
            {user.scopePaths.length > 1 ? (
              <label className="signoff-field">
                <span className="signoff-field__label">{t("queue.filter_area")}</span>
                <select className="signoff-select" value={filters.nodePath} onChange={(e) => setFilter({ nodePath: e.target.value })}>
                  <option value="">{t("queue.filter_area_all")}</option>
                  {user.scopePaths.map((pth) => (
                    <option key={pth} value={pth}>
                      {pth}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>

          {cachedTime ? <p className="signoff-muted">{t("queue.cached_at", { time: cachedTime })}</p> : null}

          {unavailable.map((s) => (
            <div key={s.app} className="signoff-alert signoff-alert--warning signoff-unavailable" role="status">
              <span id={`signoff-unavailable-${s.app}`}>{t("queue.app_unavailable", { app: t(`queue.app.${s.app}`) })}</span>
              <button
                type="button"
                className="kv-btn kv-btn--secondary"
                aria-describedby={`signoff-unavailable-${s.app}`}
                disabled={!online}
                onClick={() => void retrySource(s.app)}
              >
                {t("common.retry")}
              </button>
            </div>
          ))}

          {status === "loading" ? (
            <div className="queue-skeleton" aria-busy="true">
              <p className="signoff-muted">{t("common.loading")}</p>
            </div>
          ) : status === "error" ? (
            <div className="signoff-alert signoff-alert--error" role="alert">
              <span>{t("queue.load_error")}</span>
              <button type="button" className="kv-btn kv-btn--secondary" onClick={() => void load(filters)}>
                {t("common.retry")}
              </button>
            </div>
          ) : items.length === 0 ? (
            <section className="signoff-empty" aria-labelledby="signoff-empty-title">
              <h2 id="signoff-empty-title" className="signoff-section__heading">
                {t("queue.empty_title")}
              </h2>
              <p className="signoff-muted">{t("queue.empty_body")}</p>
            </section>
          ) : (
            <QueueList
              items={items}
              reasonOf={reasonOf}
              now={now}
              selectedId={selected?.outputId ?? null}
              hasMore={!!data?.nextCursor && online}
              loadingMore={loadingMore}
              onLoadMore={() => void loadMore()}
            />
          )}
        </div>
        <div className="signoff-layout__detail">
          {selected ? (
            <SignoffDetail
              key={`${selected.app}:${selected.outputId}`}
              app={selected.app}
              outputId={selected.outputId}
              user={user}
              online={online}
              nextHref={nextHref}
              onSessionEnded={onSessionEnded}
              onItemChanged={onItemChanged}
            />
          ) : (
            <p className="signoff-muted signoff-layout__placeholder">{t("queue.select_item")}</p>
          )}
        </div>
      </div>
    </div>
  );
}
