// SCR-012 Model evaluation (LLD FR-013 §8; UX handoff SCR-012; AC-013-2, AC-013-3, AC-013-5, BR-G1, BR-G7).
// Route #/evaluation?model=<modelVersionId> (the model param pre-expands that version). Every role may view; Run
// evaluation and Cancel run are shown to platform administrators only (the server enforces the auth-matrix).
//   - GET /api/v1/evaluation/models; tabs All / Approved / Candidate / Rejected filter client-side (aria-pressed).
//   - While a run is RUNNING it is polled every 10 s (GET /runs/{id}); when it finishes the result is announced in the
//     polite live region (eval.finished_passed / _failed / _error / _aborted) and the list is refreshed.
//   - RUNNING > 30 min → eval.run_stuck (the worker watchdog aborts at EVALUATION_RUN_TIMEOUT_S).
//   - Run: ConfirmDialog (bottom sheet < 48rem) → POST /runs → optimistic RUNNING row. 409 EVALUATION_RUN_IN_PROGRESS →
//     toast + focus the running row (details.evalRunId); 503 ANALYTICS_UNAVAILABLE → Alert with Retry; 403 → toast
//     errors.forbidden; 404 → errors.not_found. Cancel: confirm → POST /runs/{id}/cancel; 409 → eval.cancel_too_late.
//   - Offline: cached list with its time; Run / Cancel disabled (CLAUDE.md §15).
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { NetworkError, isSessionEnded, type SessionUser } from "../auth/session";
import { errorMessage, intlLocale } from "../i18n";
import {
  EvaluationApiError,
  cancelRun,
  fetchModelVersions,
  fetchRun,
  readCached,
  reportUrl,
  startRun,
  writeCached,
  type EvaluationRun,
  type ModelStatus,
  type ModelVersion,
} from "../api/evaluation";
import { ModelVersionList } from "../components/evaluation/ModelVersionList";
import { MetricTable } from "../components/evaluation/MetricTable";
import { FairnessTable } from "../components/evaluation/FairnessTable";
import "../styles/evaluation.css";

export const POLL_MS = 10_000;
const TABS: ReadonlyArray<{ id: "all" | ModelStatus; key: string }> = [
  { id: "all", key: "eval.tab_all" },
  { id: "APPROVED", key: "eval.status.APPROVED" },
  { id: "CANDIDATE", key: "eval.status.CANDIDATE" },
  { id: "REJECTED", key: "eval.status.REJECTED" },
];
const STATUS_ORDER: Record<string, number> = { APPROVED: 0, CANDIDATE: 1, REJECTED: 2, RETIRED: 3 };
const CACHE_KEY = "eval.models";

type Detail = { kind: "loading" } | { kind: "error" } | { kind: "ready"; run: EvaluationRun };
type Dialog = { kind: "run" | "cancel"; version: ModelVersion } | null;

export function modelFromHash(hash: string): string | null {
  const m = /[?&]model=([0-9a-fA-F-]{36})(?:&|$)/.exec(hash);
  return m ? m[1] : null;
}

function ConfirmDialog({ title, body, confirmLabel, onConfirm, onCancel }: { title: string; body: string; confirmLabel: string; onConfirm: () => void; onCancel: () => void }): JSX.Element {
  const { t } = useTranslation();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      } else if (e.key === "Tab") {
        const els = [cancelRef.current, okRef.current].filter(Boolean) as HTMLElement[];
        const i = els.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        els[(i + (e.shiftKey ? els.length - 1 : 1)) % els.length]?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (back && document.contains(back)) back.focus();
    };
  }, [onCancel]);
  return (
    <div className="eval-dialog-backdrop" onClick={onCancel}>
      <div className="eval-dialog" role="dialog" aria-modal="true" aria-labelledby="eval-confirm-title" aria-describedby="eval-confirm-body" onClick={(e) => e.stopPropagation()}>
        <h2 id="eval-confirm-title" className="eval-dialog__title">
          {title}
        </h2>
        <p id="eval-confirm-body" className="eval-dialog__body">
          {body}
        </p>
        <div className="eval-dialog__actions">
          <button ref={cancelRef} type="button" className="kv-btn kv-btn--secondary" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button ref={okRef} type="button" className="kv-btn kv-btn--primary" onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface ModelEvaluationProps {
  user: SessionUser;
  online: boolean;
  hash: string;
  headingRef: RefObject<HTMLHeadingElement>;
  onSessionEnded: () => void;
}

export default function ModelEvaluation({ user, online, hash, headingRef, onSessionEnded }: ModelEvaluationProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const isAdmin = user.roles.includes("platform_administrator");
  const [versions, setVersions] = useState<ModelVersion[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("all");
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const m = modelFromHash(hash);
    return new Set(m ? [m] : []);
  });
  const [details, setDetails] = useState<Record<string, Detail>>({});
  const [seriesOpen, setSeriesOpen] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<string>("");
  const [announce, setAnnounce] = useState<string>("");
  const [unavailable, setUnavailable] = useState<ModelVersion | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const seq = useRef(0);
  const requested = useRef<Set<string>>(new Set());

  const fail = useCallback(
    (err: unknown): boolean => {
      if (isSessionEnded(err)) {
        onSessionEnded();
        return true;
      }
      return false;
    },
    [onSessionEnded],
  );

  const load = useCallback(
    async (quiet = false): Promise<ModelVersion[] | null> => {
      const mine = ++seq.current;
      if (!quiet) setStatus((s) => (s === "ready" ? s : "loading"));
      try {
        const r = await fetchModelVersions();
        if (mine !== seq.current) return null;
        setVersions(r.items);
        setCachedAt(null);
        setStatus("ready");
        writeCached(user.username, CACHE_KEY, r);
        return r.items;
      } catch (err) {
        if (mine !== seq.current || fail(err)) return null;
        const cached = readCached<{ items: ModelVersion[] }>(user.username, CACHE_KEY);
        if (err instanceof NetworkError && cached) {
          setVersions(cached.data.items);
          setCachedAt(cached.at);
          setStatus("ready");
        } else if (!quiet) setStatus("error");
        return null;
      }
    },
    [user.username, fail],
  );

  useEffect(() => {
    if (!online) {
      const cached = readCached<{ items: ModelVersion[] }>(user.username, CACHE_KEY);
      if (cached) {
        setVersions(cached.data.items);
        setCachedAt(cached.at);
        setStatus("ready");
        return;
      }
    }
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) void load(true);
    wasOnline.current = online;
  }, [online, load]);

  // clock for "running since" / stuck warning
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // poll every RUNNING run every 10 s; announce the outcome and refresh the list when it finishes
  const runningIds = useMemo(
    () => versions.map((v) => v.latestRun).filter((r): r is EvaluationRun => !!r && r.status === "RUNNING").map((r) => r.evalRunId).sort().join(","),
    [versions],
  );
  useEffect(() => {
    if (!runningIds || !online) return undefined;
    const ids = runningIds.split(",");
    const id = window.setInterval(() => {
      for (const evalRunId of ids) {
        fetchRun(evalRunId).then(
          (run) => {
            setNow(Date.now());
            if (run.status === "RUNNING") return;
            const key =
              run.status === "COMPLETED" ? (run.passed ? "eval.finished_passed" : "eval.finished_failed") : run.status === "FAILED" ? "eval.finished_error" : "eval.finished_aborted";
            setAnnounce(t(key));
            setVersions((vs) => vs.map((v) => (v.latestRun?.evalRunId === run.evalRunId ? { ...v, latestRun: { ...v.latestRun, ...run } } : v)));
            requested.current.add(run.evalRunId);
            setDetails((d) => ({ ...d, [run.evalRunId]: { kind: "ready", run } }));
            void load(true);
          },
          (err) => {
            fail(err);
          },
        );
      }
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [runningIds, online, load, fail, t]);

  // the run detail (all metric rows incl. every forecast series, fairness, set version/hash) for expanded versions
  const ensureDetail = useCallback(
    (run: EvaluationRun) => {
      if (run.status === "RUNNING" || requested.current.has(run.evalRunId)) return;
      requested.current.add(run.evalRunId);
      setDetails((x) => ({ ...x, [run.evalRunId]: { kind: "loading" } }));
      fetchRun(run.evalRunId).then(
        (full) => setDetails((x) => ({ ...x, [run.evalRunId]: { kind: "ready", run: full } })),
        (err) => {
          requested.current.delete(run.evalRunId);
          if (!fail(err)) setDetails((x) => ({ ...x, [run.evalRunId]: { kind: "error" } }));
        },
      );
    },
    [fail],
  );

  useEffect(() => {
    for (const v of versions) if (expanded.has(v.modelVersionId) && v.latestRun) ensureDetail(v.latestRun);
  }, [versions, expanded, ensureDetail]);

  useEffect(() => {
    if (!toast) return undefined;
    const id = window.setTimeout(() => setToast(""), 8000);
    return () => window.clearTimeout(id);
  }, [toast]);

  const toggle = (v: ModelVersion) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(v.modelVersionId)) n.delete(v.modelVersionId);
      else n.add(v.modelVersionId);
      return n;
    });

  const setBusyFor = (id: string, on: boolean) =>
    setBusy((s) => {
      const n = new Set(s);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });

  const focusRow = (modelVersionId: string) => {
    window.setTimeout(() => {
      const el = document.getElementById(`eval-row-${modelVersionId}`);
      if (el) {
        el.scrollIntoView({ block: "center" });
        el.focus();
      }
    }, 0);
  };

  const doRun = async (v: ModelVersion) => {
    setDialog(null);
    setUnavailable(null);
    setBusyFor(v.modelVersionId, true);
    try {
      const run = await startRun(v.modelVersionId);
      setVersions((vs) => vs.map((x) => (x.modelVersionId === v.modelVersionId ? { ...x, latestRun: { ...run, status: "RUNNING" } } : x)));
      setNow(Date.now());
    } catch (err) {
      if (fail(err)) return;
      const code = err instanceof EvaluationApiError ? err.code : err instanceof NetworkError ? "ANALYTICS_UNAVAILABLE" : "INTERNAL_ERROR";
      if (code === "EVALUATION_RUN_IN_PROGRESS") {
        setToast(t("errors.evaluation_run_in_progress"));
        const runId = err instanceof EvaluationApiError && typeof err.details?.evalRunId === "string" ? err.details.evalRunId : null;
        const vs = (await load(true)) ?? versions;
        const target = vs.find((x) => runId && x.latestRun?.evalRunId === runId) ?? vs.find((x) => x.modelVersionId === v.modelVersionId);
        if (target) focusRow(target.modelVersionId);
      } else if (code === "ANALYTICS_UNAVAILABLE") {
        setUnavailable(v);
      } else if (code === "FORBIDDEN") {
        setToast(t("errors.forbidden"));
      } else if (code === "NOT_FOUND") {
        setToast(t("errors.not_found"));
      } else {
        setToast(errorMessage(code, "errors.internal_error"));
      }
    } finally {
      setBusyFor(v.modelVersionId, false);
    }
  };

  const doCancel = async (v: ModelVersion) => {
    setDialog(null);
    const run = v.latestRun;
    if (!run) return;
    setBusyFor(v.modelVersionId, true);
    try {
      const aborted = await cancelRun(run.evalRunId);
      setVersions((vs) => vs.map((x) => (x.modelVersionId === v.modelVersionId ? { ...x, latestRun: { ...run, ...aborted } } : x)));
      setToast(t("eval.finished_aborted"));
      setAnnounce(t("eval.finished_aborted"));
    } catch (err) {
      if (fail(err)) return;
      const code = err instanceof EvaluationApiError ? err.code : "INTERNAL_ERROR";
      if (code === "CONFLICT") {
        setToast(t("eval.cancel_too_late"));
        void load(true);
      } else if (code === "FORBIDDEN") setToast(t("errors.forbidden"));
      else if (code === "NOT_FOUND") setToast(t("errors.not_found"));
      else setToast(errorMessage(code, "errors.internal_error"));
    } finally {
      setBusyFor(v.modelVersionId, false);
    }
  };

  const sorted = useMemo(
    () =>
      [...versions].sort(
        (a, b) =>
          (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) ||
          a.modelName.localeCompare(b.modelName) ||
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      ),
    [versions],
  );
  const shown = tab === "all" ? sorted : sorted.filter((v) => v.status === tab);
  const countOf = (id: (typeof TABS)[number]["id"]) => (id === "all" ? versions.length : versions.filter((v) => v.status === id).length);
  const cachedTime = cachedAt ? new Intl.DateTimeFormat(intlLocale(i18n.language), { timeStyle: "short" }).format(new Date(cachedAt)) : null;

  const renderDetail = (v: ModelVersion): JSX.Element => {
    const latest = v.latestRun;
    if (!latest) return <p className="eval-muted">{t("eval.no_runs")}</p>;
    const d = details[latest.evalRunId];
    const run = d?.kind === "ready" ? { ...latest, ...d.run } : latest;
    const metrics = run.metrics ?? [];
    const allRows = metrics.filter((m) => (m.seriesKey ?? "ALL") === "ALL");
    const seriesRows = metrics.filter((m) => (m.seriesKey ?? "ALL") !== "ALL").sort((a, b) => b.value - a.value);
    const isForecast = v.modelType === "FORECAST";
    const seriesShown = seriesOpen.has(latest.evalRunId);
    const target = `${v.modelName} ${v.version}`;
    return (
      <div className="eval-detail">
        {run.status === "RUNNING" ? (
          <p className="eval-muted">{t("eval.metrics_pending")}</p>
        ) : allRows.length > 0 ? (
          <MetricTable metrics={allRows} caption={t("eval.metrics_caption", { target })} />
        ) : d?.kind === "loading" ? (
          <p className="eval-muted" aria-busy="true">
            {t("common.loading")}
          </p>
        ) : (
          <p className="eval-muted">{t("eval.no_metrics")}</p>
        )}
        {d?.kind === "error" ? (
          <p className="eval-alert eval-alert--error" role="alert">
            {t("eval.load_error")}
          </p>
        ) : null}
        {isForecast && run.status === "COMPLETED" ? (
          <div className="eval-series">
            <button
              type="button"
              className="kv-btn kv-btn--secondary eval-action"
              aria-expanded={seriesShown}
              onClick={() =>
                setSeriesOpen((s) => {
                  const n = new Set(s);
                  if (n.has(latest.evalRunId)) n.delete(latest.evalRunId);
                  else n.add(latest.evalRunId);
                  return n;
                })
              }
            >
              {t("eval.show_all_series")}
            </button>
            {seriesShown ? (
              seriesRows.length > 0 ? (
                <MetricTable metrics={seriesRows} withSeries caption={t("eval.series_caption", { count: seriesRows.length })} />
              ) : (
                <p className="eval-muted">{d?.kind === "loading" ? t("common.loading") : t("eval.no_metrics")}</p>
              )
            ) : null}
          </div>
        ) : null}
        {run.evalSetVersion || run.evalSetSha256 ? (
          <p className="eval-meta eval-mono-wrap">{t("eval.eval_set", { version: run.evalSetVersion ?? "", hash: (run.evalSetSha256 ?? "").slice(0, 8) })}</p>
        ) : null}
        {run.evalSetSplitRule ? <p className="eval-meta">{t("eval.split_rule", { rule: run.evalSetSplitRule })}</p> : null}
        {run.fairness && run.fairness.length > 0 ? <FairnessTable rows={run.fairness} /> : null}
        {run.status === "COMPLETED" ? (
          <a className="kv-btn kv-btn--secondary eval-action eval-report" href={reportUrl(run.evalRunId)} target="_blank" rel="noopener">
            {t("eval.uat_report")}
            <span className="sr-only">{target}</span>
          </a>
        ) : (
          <p className="eval-muted eval-report-pending">{t("eval.report_not_ready")}</p>
        )}
      </div>
    );
  };

  return (
    <div className="kv-page eval-page">
      <h1 ref={headingRef} tabIndex={-1} className="kv-page__title">
        {t("eval.title")}
      </h1>
      <p className="eval-banner" role="note">
        <span className="eval-banner__tag">{t("eval.data_synthetic")}</span>
        {t("eval.synthetic_banner")}
      </p>
      {!isAdmin ? <p className="eval-muted eval-admin-only">{t("eval.admin_only")}</p> : null}
      {isAdmin && !online ? <p className="eval-muted">{t("common.offline_action_disabled")}</p> : null}

      <div className="eval-tabs" role="group" aria-label={t("eval.filter_status")}>
        {TABS.map((tb) => (
          <button key={tb.id} type="button" className="eval-tab" aria-pressed={tab === tb.id} onClick={() => setTab(tb.id)}>
            {t(tb.key)}
            {status === "ready" ? <span className="eval-tab__count">{countOf(tb.id)}</span> : null}
          </button>
        ))}
      </div>

      {cachedTime ? <p className="eval-muted">{t("eval.cached_at", { time: cachedTime })}</p> : null}

      {unavailable ? (
        <div className="eval-alert eval-alert--error eval-unavailable" role="alert">
          <span>{t("errors.analytics_unavailable")}</span>
          <button type="button" className="kv-btn kv-btn--secondary" disabled={!online} onClick={() => void doRun(unavailable)}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      {status === "loading" ? (
        <div className="eval-skeleton" aria-busy="true">
          <div className="eval-skeleton__row" />
          <div className="eval-skeleton__row" />
          <div className="eval-skeleton__row" />
          <p className="sr-only">{t("common.loading")}</p>
        </div>
      ) : status === "error" ? (
        <div className="eval-alert eval-alert--error" role="alert">
          <span>{t("eval.load_error")}</span>
          <button type="button" className="kv-btn kv-btn--secondary" onClick={() => void load()}>
            {t("common.retry")}
          </button>
        </div>
      ) : versions.length === 0 ? (
        <section className="eval-empty" aria-labelledby="eval-empty-title">
          <h2 id="eval-empty-title" className="eval-empty__title">
            {t("eval.empty_title")}
          </h2>
        </section>
      ) : shown.length === 0 ? (
        <p className="eval-muted">{t("eval.tab_empty")}</p>
      ) : (
        <ModelVersionList
          versions={shown}
          all={versions}
          isAdmin={isAdmin}
          online={online}
          now={now}
          expanded={expanded}
          onToggle={toggle}
          onRun={(v) => setDialog({ kind: "run", version: v })}
          onCancel={(v) => setDialog({ kind: "cancel", version: v })}
          busy={busy}
          renderDetail={renderDetail}
        />
      )}

      {dialog ? (
        <ConfirmDialog
          title={
            dialog.kind === "run"
              ? t("eval.run_confirm_title", { model: dialog.version.modelName, version: dialog.version.version })
              : t("eval.cancel_confirm_title")
          }
          body={dialog.kind === "run" ? t("eval.run_confirm_body") : t("eval.cancel_confirm_body")}
          confirmLabel={dialog.kind === "run" ? t("eval.run") : t("eval.cancel")}
          onCancel={() => setDialog(null)}
          onConfirm={() => void (dialog.kind === "run" ? doRun(dialog.version) : doCancel(dialog.version))}
        />
      ) : null}

      <div className="sr-only" role="status" aria-live="polite" data-testid="eval-live">
        {announce}
      </div>
      {toast ? (
        <div className="eval-toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
