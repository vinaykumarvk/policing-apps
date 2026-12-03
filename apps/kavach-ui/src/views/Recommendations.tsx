// SCR-011 Patrol and resource recommendations (LLD FR-014 §8.1; UX handoff SCR-011 + Amendment R-05; requirements v1.9
// R-04 / R-05). Route #/recommendations?district&date&shift&id.
//   - The district crime analyst picks district, date and shift and taps 'Generate plan' (ConfirmDialog → POST create;
//     the plan is raised pending sign-off). The analyst never signs or issues.
//   - SP/CP and above see plans read-only — no Generate control — with 'Sign' (opens the SCR-010 sign-off sheet) while
//     pending, and 'Issue to stations' once signed and before the end of the shift (ConfirmDialog listing the stations).
//   - Below district and administrators never reach this view (routes.tsx; PermissionNotice reco.no_access).
// Offline: cached plans readable, Generate / Issue disabled with the reason. ANALYTICS_UNAVAILABLE → Alert + Retry and
// Generate disabled for 30 s. Every string via t(); tables become cards < 48rem; sticky actions carry safe-area padding.
import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { NetworkError, isSessionEnded, type SessionUser } from "../auth/session";
import { errorMessage } from "../i18n";
import { KavachApiError, readCached, writeCached } from "../api/client";
import { fetchNodes, homeNode, nodeName, withinScope, type HierarchyNode } from "../api/hierarchy";
import {
  LIVE_STATUSES,
  SHIFTS,
  createRecommendation,
  currentShift,
  getRecommendation,
  issueRecommendation,
  listRecommendations,
  riskWordKey,
  shiftProblem,
  type Recommendation,
  type Shift,
} from "../api/recommendations";
import { ConfirmDialog, EmptyState, ErrorAlert, SkeletonBlock, StaleDataNotice, SyntheticDataBadge, formatTime, hashParams, replaceHashParams, useToast } from "../components/fr011/common";
import { AllocationTable, StationTotals, stationRows } from "../components/recommendations/AllocationParts";
import "../styles/recommendations.css";

const RecoMap = lazy(() => import("../components/recommendations/RecoMap"));
const SIGNER_ROLES = ["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sp"];
const COOLDOWN_MS = 30_000;

/** The map chunk may be unreachable (first opened offline): the list view stays. */
class MapBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export interface RecommendationsProps {
  user: SessionUser;
  online: boolean;
  hash: string;
  onSessionEnded: () => void;
}

const isDate = (s: string | null): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const isUuid = (s: string | null): s is string => !!s && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

function codeOf(err: unknown): string {
  return err instanceof KavachApiError ? err.code : (err as { code?: string })?.code ?? "INTERNAL_ERROR";
}

export default function Recommendations({ user, online, hash, onSessionEnded }: RecommendationsProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const { toast, show } = useToast();
  const lang = i18n.language;
  const isOfficer = user.roles.some((r) => SIGNER_ROLES.includes(r));
  const isAnalyst = !isOfficer && user.roles.includes("analyst");

  const initial = useMemo(() => {
    const p = hashParams(hash);
    const cur = currentShift(Date.now());
    const sh = p.get("shift");
    return {
      district: p.get("district"),
      date: isDate(p.get("date")) ? (p.get("date") as string) : cur.shiftDate,
      shift: (SHIFTS as readonly string[]).includes(sh ?? "") ? (sh as Shift) : cur.shift,
      id: isUuid(p.get("id")) ? (p.get("id") as string) : null,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [districts, setDistricts] = useState<HierarchyNode[] | null>(null);
  const [district, setDistrict] = useState<string>("");
  const [date, setDate] = useState(initial.date);
  const [shift, setShift] = useState<Shift>(initial.shift);
  const [selectedId, setSelectedId] = useState<string | null>(initial.id);
  const [plans, setPlans] = useState<Recommendation[]>([]);
  const [plansFor, setPlansFor] = useState("");
  const [listState, setListState] = useState<"loading" | "ready" | "error">("loading");
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [detail, setDetail] = useState<Recommendation | null>(null);
  const [detailState, setDetailState] = useState<"idle" | "loading" | "ready" | "not_found" | "error">("idle");
  const [generating, setGenerating] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [confirm, setConfirm] = useState<"generate" | "issue" | null>(null);
  const [genError, setGenError] = useState<{ kind: "analytics" | "no_candidates" | "other"; message: string } | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [view, setView] = useState<"map" | "list">("map");
  const [now, setNow] = useState(() => Date.now());
  const listSeq = useRef(0);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, []);
  useEffect(() => {
    if (cooldownUntil <= Date.now()) return undefined;
    const id = window.setTimeout(() => setNow(Date.now()), cooldownUntil - Date.now() + 50);
    return () => window.clearTimeout(id);
  }, [cooldownUntil]);

  // districts in scope (DISTRICT nodes under each scope path; the server answers scope-limited nodes only)
  useEffect(() => {
    let live = true;
    const roots = user.scopePaths;
    let failed = false;
    const fetchAll = roots.map((r) =>
      fetchNodes({ under: r, level: "DISTRICT", limit: 60 }).then(
        (x) => x.items,
        () => {
          failed = true;
          return [] as HierarchyNode[];
        },
      ),
    );
    void Promise.all(fetchAll).then((lists) => {
      if (!live) return;
      const seen = new Map<string, HierarchyNode>();
      for (const n of lists.flat()) if (n.level === "DISTRICT" && withinScope(n.nodePath, roots)) seen.set(n.nodePath, n);
      let list = [...seen.values()].sort((a, b) => nodeName(a, "en", a.nodePath).localeCompare(nodeName(b, "en", b.nodePath)));
      // offline: the districts seen last time (sessionStorage, per user)
      if (failed && list.length === 0) list = readCached<HierarchyNode[]>(user.username, "reco.districts")?.data ?? [];
      else if (!failed) writeCached(user.username, "reco.districts", list);
      setDistricts(list);
      const home = homeNode(user);
      const fromUrl = initial.district && list.find((n) => n.nodePath === initial.district);
      if (initial.district && !fromUrl) show(t("errors.out_of_scope"), "error");
      const pick =
        (fromUrl ? fromUrl : null) ??
        list.find((n) => n.nodePath === home) ??
        list.find((n) => !!home && (home.startsWith(`${n.nodePath}.`) || n.nodePath.startsWith(`${home}.`))) ??
        list[0] ??
        null;
      setDistrict(pick?.nodePath ?? "");
      if (!pick) setListState("ready");
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (district) replaceHashParams("recommendations", { district, date, shift, id: selectedId });
  }, [district, date, shift, selectedId]);

  const listKey = `reco.list.${district}.${date}`;
  const loadList = useCallback(async (): Promise<Recommendation[]> => {
    if (!district) return [];
    const mine = ++listSeq.current;
    setListState("loading");
    try {
      const page = await listRecommendations({ districtPath: district, shiftDate: date });
      if (mine !== listSeq.current) return [];
      const items = page.items ?? [];
      setPlans(items);
      setPlansFor(listKey);
      setCachedAt(null);
      setListState("ready");
      writeCached(user.username, listKey, items);
      return items;
    } catch (err) {
      if (mine !== listSeq.current) return [];
      if (isSessionEnded(err)) {
        onSessionEnded();
        return [];
      }
      const cached = readCached<Recommendation[]>(user.username, listKey);
      if (err instanceof NetworkError && cached) {
        setPlans(cached.data);
        setPlansFor(listKey);
        setCachedAt(cached.at);
        setListState("ready");
        return cached.data;
      }
      if (codeOf(err) === "OUT_OF_SCOPE") {
        show(t("errors.out_of_scope"), "error");
        setDistrict(districts?.[0]?.nodePath ?? "");
        return [];
      }
      setListState("error");
      return [];
    }
  }, [district, date, listKey, user.username, onSessionEnded, show, t, districts]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  // the plan of the selected shift: a live one first, else the newest
  const forShift = useMemo(() => {
    const mine = plans.filter((p) => p.shift === shift);
    return mine.find((p) => (LIVE_STATUSES as string[]).includes(p.status)) ?? mine[0] ?? null;
  }, [plans, shift]);
  const livePlan = plans.find((p) => p.shift === shift && (LIVE_STATUSES as string[]).includes(p.status)) ?? null;

  // no explicit selection (deep link / card) → the plan of the selected shift, once the list of THIS district/date is in
  useEffect(() => {
    if (listState !== "ready" || plansFor !== listKey || selectedId) return;
    if (forShift) setSelectedId(forShift.recommendationId);
  }, [listState, plansFor, listKey, forShift, selectedId]);

  const detailKey = (id: string) => `reco.item.${id}`;
  const loadDetail = useCallback(
    async (id: string) => {
      setDetailState((s) => (s === "ready" ? s : "loading"));
      try {
        const rec = await getRecommendation(id);
        setDetail(rec);
        setDetailState("ready");
        writeCached(user.username, detailKey(id), rec);
      } catch (err) {
        if (isSessionEnded(err)) return onSessionEnded();
        const cached = readCached<Recommendation>(user.username, detailKey(id));
        if (err instanceof NetworkError && cached) {
          setDetail(cached.data);
          setDetailState("ready");
          return;
        }
        const fromList = plans.find((p) => p.recommendationId === id);
        if (err instanceof NetworkError && fromList) {
          setDetail(fromList);
          setDetailState("ready");
          return;
        }
        setDetail(null);
        setDetailState(codeOf(err) === "NOT_FOUND" ? "not_found" : "error");
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user.username, onSessionEnded, plans],
  );

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setDetailState("idle");
      return;
    }
    if (detail?.recommendationId !== selectedId) {
      const fromList = plans.find((p) => p.recommendationId === selectedId);
      if (fromList) {
        setDetail(fromList);
        setDetailState("ready");
      }
    }
    void loadDetail(selectedId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  const problem = shiftProblem(date, shift, now);
  const coolingDown = cooldownUntil > now;
  const districtNode = districts?.find((d) => d.nodePath === district) ?? null;
  const districtLabel = nodeName(districtNode, lang, district);

  const generate = async () => {
    setConfirm(null);
    setGenerating(true);
    setGenError(null);
    try {
      const rec = await createRecommendation({ districtPath: district, shiftDate: date, shift });
      show(t("reco.sent_for_signoff"));
      setDetail(rec);
      setDetailState("ready");
      writeCached(user.username, detailKey(rec.recommendationId), rec);
      setSelectedId(rec.recommendationId);
      await loadList();
    } catch (err) {
      if (isSessionEnded(err)) return onSessionEnded();
      if (err instanceof NetworkError) {
        setGenError({ kind: "other", message: t("common.network_error") });
        return;
      }
      const code = codeOf(err);
      const details = err instanceof KavachApiError ? err.details : null;
      if (code === "ANALYTICS_UNAVAILABLE") {
        const wait = err instanceof KavachApiError && err.retryAfterSeconds ? err.retryAfterSeconds * 1000 : COOLDOWN_MS;
        setCooldownUntil(Date.now() + wait);
        setNow(Date.now());
        setGenError({ kind: "analytics", message: t("reco.analytics_down") });
      } else if (code === "CONFLICT" && details && typeof details.recommendationId === "string") {
        show(t("reco.exists"));
        const items = await loadList();
        // an analyst sees only own requests: a scheduler / other analyst plan is not selectable (it would answer 404)
        if (items.some((p) => p.recommendationId === details.recommendationId)) setSelectedId(details.recommendationId);
        else setGenError({ kind: "other", message: t("reco.exists") });
      } else if (code === "CONFLICT" && details?.noCandidateCells) {
        setGenError({ kind: "no_candidates", message: t("reco.no_candidates") });
      } else if (code === "OUT_OF_SCOPE") {
        show(t("errors.out_of_scope"), "error");
      } else if (code === "VALIDATION_ERROR" && problem) {
        setGenError({ kind: "other", message: t(problem) });
      } else {
        const requestId = err instanceof KavachApiError ? err.requestId ?? "-" : "-";
        setGenError({ kind: "other", message: code === "INTERNAL_ERROR" ? t("errors.internal_error", { requestId }) : errorMessage(code, "errors.validation_error") });
      }
    } finally {
      setGenerating(false);
    }
  };

  const issue = async () => {
    if (!detail) return;
    setConfirm(null);
    setIssuing(true);
    try {
      const rec = await issueRecommendation(detail.recommendationId);
      setDetail(rec);
      writeCached(user.username, detailKey(rec.recommendationId), rec);
      show(t("reco.issued"));
      void loadList();
    } catch (err) {
      if (isSessionEnded(err)) return onSessionEnded();
      if (err instanceof NetworkError) {
        show(t("common.network_error"), "error");
        return;
      }
      const code = codeOf(err);
      if (code === "RECOMMENDATION_ALREADY_ISSUED") {
        void loadDetail(detail.recommendationId);
      } else if (["RECOMMENDATION_NOT_SIGNED", "AI_GATE_SIGNOFF_REQUIRED", "AI_OUTPUT_NO_SIGNOFF"].includes(code)) {
        show(t("errors.recommendation_not_signed"), "error");
        void loadDetail(detail.recommendationId);
      } else if (code === "NOT_FOUND") {
        show(t("common.not_found_or_no_access"), "error");
      } else {
        show(errorMessage(code, "errors.conflict"), "error");
      }
    } finally {
      setIssuing(false);
    }
  };

  const generateDisabled = !online || generating || coolingDown || !!problem || !district || !!livePlan;
  const generateNote = !online ? t("common.offline_action_disabled") : problem ? t(problem) : null;

  const stationsOf = (r: Recommendation) => [...new Set(r.areas.map((a) => a.psCd))].sort();
  const requester = (r: Recommendation) => (r.requestedBy && /^system(:|$)/.test(r.requestedBy) ? t("reco.requester_system") : r.requestedBy ?? "");

  return (
    <div className="reco-page">
      <div className="reco-head">
        <SyntheticDataBadge />
      </div>

      <section className="reco-pickers" aria-label={t("reco.title")}>
        <div className="reco-field">
          <label className="fr-field__label" htmlFor="reco-district">
            {t("reco.district")}
          </label>
          {districts !== null && districts.length === 0 ? (
            <p className="fr-muted">{t("reco.no_district")}</p>
          ) : (
            <select
              id="reco-district"
              className="fr-input fr-select"
              value={district}
              onChange={(e) => {
                setDistrict(e.target.value);
                setSelectedId(null);
              }}
              disabled={districts === null}
            >
              {(districts ?? []).map((d) => (
                <option key={d.nodePath} value={d.nodePath}>
                  {nodeName(d, lang, d.nodePath)}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="reco-field">
          <label className="fr-field__label" htmlFor="reco-date">
            {t("reco.date")}
          </label>
          <input
            id="reco-date"
            className="fr-input"
            type="date"
            value={date}
            onChange={(e) => {
              if (isDate(e.target.value)) {
                setDate(e.target.value);
                setSelectedId(null);
              }
            }}
          />
        </div>
        <fieldset className="reco-shift" aria-describedby={problem ? "reco-shift-problem" : undefined}>
          <legend className="fr-field__label">{t("reco.shift")}</legend>
          <div className="reco-shift__options">
            {SHIFTS.map((s) => (
              <label key={s} className="reco-shift__option">
                <input
                  type="radio"
                  name="reco-shift"
                  value={s}
                  checked={shift === s}
                  onChange={() => {
                    setShift(s);
                    setSelectedId(null);
                  }}
                />
                <span className="reco-shift__label">{t(`reco.shift.${s}`)}</span>
              </label>
            ))}
          </div>
          {problem && isAnalyst ? (
            <p id="reco-shift-problem" className="fr-field__error" role="status">
              {t(problem)}
            </p>
          ) : null}
        </fieldset>
      </section>

      {cachedAt ? <StaleDataNotice kind="offline" time={formatTime(cachedAt, lang)} /> : null}
      {genError ? (
        <ErrorAlert message={genError.message} onRetry={genError.kind === "analytics" && isAnalyst ? () => void generate() : undefined} />
      ) : null}
      {generating ? (
        <div className="reco-generating" aria-busy="true">
          <p role="status">{t("reco.generating")}</p>
          <SkeletonBlock lines={4} />
        </div>
      ) : null}

      {plans.length > 0 ? (
        <section className="reco-plans" aria-labelledby="reco-plans-h">
          <h2 id="reco-plans-h" className="reco-h2">
            {t("reco.plans")}
          </h2>
          <ul className="reco-plans__list">
            {plans.map((p) => (
              <li key={p.recommendationId}>
                <button
                  type="button"
                  className="reco-plan-card"
                  aria-pressed={selectedId === p.recommendationId}
                  data-recommendation-id={p.recommendationId}
                  onClick={() => {
                    setShift(p.shift);
                    setSelectedId(p.recommendationId);
                  }}
                >
                  <span>{t("reco.plan_card", { shift: t(`reco.shift.${p.shift}`), count: p.areas.length })}</span>
                  <span className={`reco-status reco-status--${p.status.toLowerCase()}`}>{t(`reco.status.${p.status}`)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {listState === "loading" && !detail ? <SkeletonBlock lines={3} /> : null}
      {listState === "error" ? <ErrorAlert message={t("common.network_error")} onRetry={() => void loadList()} /> : null}

      {listState === "ready" && !detail && !generating && detailState !== "loading" ? (
        detailState === "not_found" ? (
          <p className="fr-error" role="alert">
            {t("common.not_found_or_no_access")}
          </p>
        ) : (
          <EmptyState
            title={t("reco.empty_title")}
            body={t(isAnalyst ? "reco.empty_body_analyst" : "reco.empty_body_officer")}
            action={
              isAnalyst ? (
                <div className="reco-generate">
                  <button type="button" className="kv-btn kv-btn--primary fr-btn fr-btn--primary" disabled={generateDisabled} onClick={() => setConfirm("generate")}>
                    {t("reco.generate")}
                  </button>
                  {generateNote ? <p className="fr-muted">{generateNote}</p> : null}
                </div>
              ) : undefined
            }
          />
        )
      ) : null}

      {detail ? (
        <article className="reco-detail" aria-labelledby="reco-detail-h" data-status={detail.status}>
          <header className="reco-detail__head">
            <h2 id="reco-detail-h" className="reco-h2">
              {t("reco.summary", { n: detail.areas.length, district: districtLabel, shift: t(`reco.shift.${detail.shift}`), date: formatTime(`${detail.shiftDate}T12:00:00Z`, lang, { dateStyle: "medium" }) })}
            </h2>
            <span className={`reco-status reco-status--${detail.status.toLowerCase()}`} data-testid="reco-status">
              {t(`reco.status.${detail.status}`)}
            </span>
            <p className={`fr-muted reco-valid${detail.status === "PENDING_SIGNOFF" && new Date(detail.expiresAt).getTime() - now < 3_600_000 ? " reco-valid--soon" : ""}`}>
              {t("reco.valid_until", { time: formatTime(detail.expiresAt, lang) })}
            </p>
            {detail.requestedBy ? <p className="fr-muted">{t("reco.requested_by", { name: requester(detail) })}</p> : null}
            {detail.provenance?.stale ? <StaleDataNotice kind="stale" time={formatTime(detail.provenance.computedAt ?? null, lang)} /> : null}
          </header>

          {detail.areas.length > 0 ? (
            <section className="reco-areas" aria-label={t("reco.view_mode")}>
              <div className="reco-view-toggle" role="group" aria-label={t("reco.view_mode")}>
                <button type="button" className="reco-view-btn" aria-pressed={view === "map"} onClick={() => setView("map")}>
                  {t("reco.view_map")}
                </button>
                <button type="button" className="reco-view-btn" aria-pressed={view === "list"} onClick={() => setView("list")}>
                  {t("common.view_list")}
                </button>
              </div>
              {view === "map" ? (
                <MapBoundary fallback={<AreaList rec={detail} />}>
                  <Suspense fallback={<SkeletonBlock lines={3} />}>
                    <RecoMap areas={detail.areas} />
                  </Suspense>
                </MapBoundary>
              ) : (
                <AreaList rec={detail} />
              )}
            </section>
          ) : null}

          <section aria-labelledby="reco-alloc-h">
            <h3 id="reco-alloc-h" className="reco-h3">
              {t("reco.allocation")}
            </h3>
            <AllocationTable areas={detail.areas} />
          </section>

          <section aria-labelledby="reco-totals-h">
            <h3 id="reco-totals-h" className="reco-h3">
              {t("reco.totals")}
            </h3>
            <StationTotals stations={stationRows(detail.areas, detail.stations as unknown as Array<Record<string, unknown>> | undefined)} />
          </section>

          <section className="reco-signoff" aria-labelledby="reco-signoff-h">
            <h3 id="reco-signoff-h" className="reco-h3">
              {t("reco.signoff_heading")}
            </h3>
            {detail.signoff ? (
              <>
                <p>
                  {t("reco.signed_by", {
                    name: detail.signoff.signerUserId,
                    rank: detail.signoff.signerRank ?? "",
                    decision: t(`reco.decision.${detail.signoff.decision}`),
                  })}
                </p>
                <p className="fr-muted reco-basis">{t("reco.signoff_basis", { basis: detail.signoff.basis })}</p>
              </>
            ) : detail.status === "PENDING_SIGNOFF" ? (
              <p>{t("reco.pending_note")}</p>
            ) : detail.status === "EXPIRED" ? (
              <p>{t("reco.expired_note")}</p>
            ) : null}
            {detail.status === "REJECTED" ? <p>{t("reco.rejected_note")}</p> : null}
            {detail.status === "SIGNED" && new Date(detail.expiresAt).getTime() <= now ? <p>{t("reco.expired_signed_note")}</p> : null}
            {detail.issue ? <p data-testid="reco-issued-by">{t("reco.issued_by", { name: detail.issue.issuedBy, time: formatTime(detail.issue.issuedAt, lang) })}</p> : null}
          </section>

          <ActionBar
            rec={detail}
            user={user}
            isOfficer={isOfficer}
            isAnalyst={isAnalyst}
            online={online}
            now={now}
            issuing={issuing}
            onIssue={() => setConfirm("issue")}
            generateDisabled={generateDisabled}
            onGenerate={() => setConfirm("generate")}
            generateNote={generateNote}
          />
        </article>
      ) : null}

      {confirm === "generate" ? (
        <ConfirmDialog
          title={t("reco.generate_confirm_title", { district: districtLabel })}
          body={t("reco.generate_confirm_body", { district: districtLabel })}
          confirmLabel={t("reco.generate")}
          onConfirm={() => void generate()}
          onCancel={() => setConfirm(null)}
        />
      ) : null}
      {confirm === "issue" && detail ? (
        <ConfirmDialog
          title={t("reco.issue_confirm_title", { count: stationsOf(detail).length })}
          body={t("reco.issue_confirm_body", { stations: stationsOf(detail).join(", ") })}
          confirmLabel={t("reco.issue")}
          onConfirm={() => void issue()}
          onCancel={() => setConfirm(null)}
        />
      ) : null}
      {toast}
    </div>
  );
}

function AreaList({ rec }: { rec: Recommendation }): JSX.Element {
  const { t } = useTranslation();
  return (
    <ol className="reco-area-list" data-testid="reco-area-list">
      {[...rec.areas]
        .sort((a, b) => a.rankNo - b.rankNo)
        .map((a) => (
          <li key={a.rankNo}>
            {t("reco.list_item", {
              rank: a.rankNo,
              station: a.psCd,
              risk: t("reco.risk_level", { level: t(riskWordKey(a.predictedRisk)), value: a.predictedRisk.toFixed(2) }),
            })}
          </li>
        ))}
    </ol>
  );
}

function ActionBar(p: {
  rec: Recommendation;
  user: SessionUser;
  isOfficer: boolean;
  isAnalyst: boolean;
  online: boolean;
  now: number;
  issuing: boolean;
  onIssue: () => void;
  generateDisabled: boolean;
  onGenerate: () => void;
  generateNote: string | null;
}): JSX.Element | null {
  const { t } = useTranslation();
  const { rec } = p;
  const live = new Date(rec.expiresAt).getTime() > p.now;
  let content: ReactNode = null;
  if (p.isOfficer && rec.status === "PENDING_SIGNOFF" && live && rec.requestedBy !== p.user.username) {
    content = (
      <a className="kv-btn kv-btn--primary sticky-action-bar__primary reco-action" href={`#/signoff/kavach/${encodeURIComponent(rec.outputId)}`}>
        {t("reco.sign")}
      </a>
    );
  } else if (p.isOfficer && rec.status === "SIGNED" && live) {
    content = (
      <>
        {!p.online ? <p className="sticky-action-bar__note">{t("common.offline_action_disabled")}</p> : null}
        <button type="button" className="kv-btn kv-btn--primary sticky-action-bar__primary reco-action" disabled={!p.online || p.issuing} onClick={p.onIssue}>
          {t("reco.issue")}
        </button>
      </>
    );
  } else if (p.isAnalyst && (rec.status === "REJECTED" || rec.status === "EXPIRED" || (rec.status === "SIGNED" && !live))) {
    content = (
      <>
        {p.generateNote ? <p className="sticky-action-bar__note">{p.generateNote}</p> : null}
        <button type="button" className="kv-btn kv-btn--secondary sticky-action-bar__primary reco-action" disabled={p.generateDisabled} onClick={p.onGenerate}>
          {t("reco.generate_again")}
        </button>
      </>
    );
  }
  if (!content) return null;
  return (
    <div className="sticky-action-bar reco-actions" data-testid="reco-actions">
      {content}
    </div>
  );
}
