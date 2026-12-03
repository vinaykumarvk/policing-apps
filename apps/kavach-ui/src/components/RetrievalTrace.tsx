// SCR-003 Retrieval trace drawer (UX handoff SCR-003, CMP-008/009; LLD FR-005 §8; AC-UX-008, AT-FR005-E01..E03).
// Drawer: role=dialog aria-modal aria-labelledby; ≥ 48rem a right panel min(100%, 28rem); < 48rem a bottom sheet
// (max-height 90dvh, scrollable, safe-area footer). Focus moves to the title, or to source n's heading when opened from
// citation [n]; Tab is trapped inside; Esc closes (the parent restores focus to the opener and the URL). Sections: route
// (badge + reason), steps as an <ol> with durations in text, sources (title, page, excerpt ≤ 1200 chars, "Read full
// excerpt" only when cut). All document/model text is rendered as text, never HTML. Excerpts are kept in memory only.
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { Citation, QueryResponse, TraceStep } from "../api/query";
import { fetchExcerpt } from "../api/documents";
import { RouteBadge } from "./query/RouteBadge";

export const EXCERPT_MAX = 1200;

/** A trace to show: the loaded response plus, for a rejected question, the rejection reason. */
export interface TraceData {
  queryId: string;
  route: QueryResponse["route"];
  routeReason: string | null;
  trace: TraceStep[];
  citations: Citation[];
  latencyMs: number;
  /** QUERY_REJECTED: steps end at VALIDATE with "Stopped: <reason>" */
  rejectedReason?: string | null;
}

function seconds(ms: number): string {
  return (Math.max(0, ms) / 1000).toFixed(1);
}

function excerptWasCut(excerpt: string): boolean {
  const s = excerpt.trimEnd();
  return s.length >= EXCERPT_MAX || s.endsWith("…") || s.endsWith("...");
}

function countOf(v: unknown): number | null {
  if (Array.isArray(v)) return v.length;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  return null;
}

/** Steps to show: a rejected question stops at its (last) VALIDATE step; nothing after it is shown. */
export function visibleSteps(trace: readonly TraceStep[], rejected: boolean): TraceStep[] {
  if (!rejected) return [...trace];
  let cut = -1;
  trace.forEach((s, i) => {
    if (s.step === "VALIDATE") cut = i;
  });
  const kept = cut >= 0 ? trace.slice(0, cut + 1) : [...trace];
  return kept.filter((s) => s.step !== "EXECUTE" && s.step !== "RATIONALE");
}

function RouteReason({ reason }: { reason: string | null }): JSX.Element | null {
  const { t } = useTranslation();
  if (!reason) return null;
  if (reason === "USER_FORCED" || reason === "NO_DOCUMENTS") return <p className="kv-trace__text">{t(`trace.route_reason.${reason}`)}</p>;
  // model-written reason: shown verbatim (text only), without the "LLM:" prefix
  const text = reason.replace(/^LLM:\s*/, "");
  return (
    <p className="kv-trace__text" lang="en">
      {text}
    </p>
  );
}

function StepDetail({ step }: { step: TraceStep }): JSX.Element | null {
  const { t } = useTranslation();
  const d = step.detail ?? {};
  if (step.step === "EXECUTE") {
    const n = countOf(d.rowCount ?? d.rows);
    return n === null ? null : <span className="kv-trace__detail">{t("trace.detail_rows", { count: n })}</span>;
  }
  if (step.step === "RETRIEVE") {
    const n = countOf(d.sources ?? d.count);
    return n === null ? null : <span className="kv-trace__detail">{t("trace.detail_sources", { count: n })}</span>;
  }
  return null;
}

type ExcerptState = { kind: "idle" } | { kind: "loading" } | { kind: "loaded"; content: string } | { kind: "error" } | { kind: "not_found" };

function SourceItem({ citation, online, onSessionEnded }: { citation: Citation; online: boolean; onSessionEnded: () => void }): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<ExcerptState>({ kind: "idle" });
  const cut = excerptWasCut(citation.excerpt);
  const load = async () => {
    setState({ kind: "loading" });
    const r = await fetchExcerpt(citation.documentId, citation.chunkId);
    if (r.ok) setState({ kind: "loaded", content: r.excerpt.content });
    else if (r.kind === "session_ended") onSessionEnded();
    else if (r.kind === "not_found") setState({ kind: "not_found" });
    else setState({ kind: "error" });
  };
  const shown = state.kind === "loaded" ? state.content : citation.excerpt.slice(0, EXCERPT_MAX);
  return (
    <li className="kv-trace__source">
      <h3 id={`src-${citation.n}`} className="kv-trace__source-title" tabIndex={-1}>
        <span className="kv-trace__num">{`[${citation.n}]`}</span> <span>{citation.title}</span>
      </h3>
      {citation.page !== null && citation.page !== undefined ? <p className="kv-trace__meta">{t("trace.page", { page: citation.page })}</p> : null}
      {citation.docType ? (
        <p className="kv-trace__meta" lang="en">
          {citation.docType}
        </p>
      ) : null}
      <p className="kv-trace__excerpt">{shown}</p>
      {state.kind === "loading" ? (
        <div className="kv-trace__skeleton" aria-hidden="true">
          <div className="kv-q-skeleton" />
          <div className="kv-q-skeleton kv-q-skeleton--short" />
        </div>
      ) : null}
      {state.kind === "error" ? (
        <div className="kv-trace__error" role="alert">
          <p>{t("trace.excerpt_error")}</p>
          <button type="button" className="kv-btn kv-btn--secondary" disabled={!online} onClick={() => void load()}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}
      {state.kind === "not_found" ? (
        <p className="kv-trace__error" role="alert">
          {t("common.not_found_or_no_access")}
        </p>
      ) : null}
      {cut && (state.kind === "idle" || state.kind === "loading") ? (
        <div className="kv-trace__actions">
          <button type="button" className="kv-btn kv-btn--ghost" disabled={!online || state.kind === "loading"} onClick={() => void load()}>
            {t("trace.open_excerpt")}
          </button>
          {!online ? <span className="kv-trace__offline">{t("common.offline_action_disabled")}</span> : null}
        </div>
      ) : null}
    </li>
  );
}

export interface RetrievalTraceProps {
  data: TraceData;
  /** citation number the drawer was opened from (focus goes to its heading) */
  source: number | null;
  online: boolean;
  onClose: () => void;
  onSessionEnded: () => void;
}

export function RetrievalTrace({ data, source, online, onClose, onSessionEnded }: RetrievalTraceProps): JSX.Element {
  const { t } = useTranslation();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const rejected = Boolean(data.rejectedReason);
  const steps = visibleSteps(data.trace, rejected);

  useEffect(() => {
    const target = source !== null ? panelRef.current?.querySelector<HTMLElement>(`#src-${source}`) : null;
    (target ?? titleRef.current)?.focus();
    target?.scrollIntoView?.({ block: "start" });
  }, [source, data.queryId]);

  // Esc closes wherever focus is (the parent restores focus to the opener)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key !== "Tab" || !panelRef.current) return;
      const focusables = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'),
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !panelRef.current.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    },
    [],
  );

  const reasonText = data.rejectedReason
    ? t(`query.reject_reason.${data.rejectedReason}`, { defaultValue: t("query.reject_reason.PARSE_ERROR") })
    : "";

  return (
    <div className="kv-trace-backdrop" onClick={onClose}>
      <div
        ref={panelRef}
        className="kv-trace"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="kv-trace__handle" aria-hidden="true" />
        <div className="kv-trace__head">
          <h2 id={titleId} ref={titleRef} tabIndex={-1} className="kv-trace__title">
            {t("trace.title")}
          </h2>
          <button type="button" className="kv-icon-btn kv-trace__close" aria-label={t("common.close")} onClick={onClose}>
            <svg viewBox="0 0 24 24" aria-hidden="true" width="20" height="20">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>

        <div className="kv-trace__body">
          <section className="kv-trace__section" aria-labelledby={`${titleId}-route`}>
            <h3 id={`${titleId}-route`} className="kv-trace__heading">
              {t("trace.route")}
            </h3>
            <div className="kv-trace__route">
              <RouteBadge route={data.route} />
            </div>
            <RouteReason reason={data.routeReason} />
          </section>

          <section className="kv-trace__section" aria-labelledby={`${titleId}-steps`}>
            <h3 id={`${titleId}-steps`} className="kv-trace__heading">
              {t("trace.steps")}
            </h3>
            {steps.length === 0 && !rejected ? (
              <p className="kv-trace__text">{t("trace.no_steps")}</p>
            ) : (
              <ol className="kv-trace__steps">
                {steps.map((s, i) => (
                  <li key={`${s.step}-${i}`} className="kv-trace__step">
                    <span className="kv-trace__step-name">{t(`trace.step.${s.step}`, { defaultValue: s.step })}</span>
                    <span className="kv-trace__step-time">{t("trace.step_duration", { seconds: seconds(s.durationMs) })}</span>
                    <StepDetail step={s} />
                  </li>
                ))}
                {rejected ? (
                  <li className="kv-trace__step kv-trace__step--stopped">
                    <span className="kv-trace__step-name">{t("trace.stopped", { reason: reasonText })}</span>
                  </li>
                ) : null}
              </ol>
            )}
          </section>

          <section className="kv-trace__section" aria-labelledby={`${titleId}-sources`}>
            <h3 id={`${titleId}-sources`} className="kv-trace__heading">
              {t("trace.sources")}
            </h3>
            {data.citations.length === 0 ? (
              <p className="kv-trace__text">{t("trace.no_sources")}</p>
            ) : (
              <ul className="kv-trace__sources">
                {data.citations.map((c) => (
                  <SourceItem key={`${c.n}-${c.chunkId}`} citation={c} online={online} onSessionEnded={onSessionEnded} />
                ))}
              </ul>
            )}
          </section>
        </div>

        <p className="kv-trace__footer">{t("trace.total_time", { seconds: seconds(data.latencyMs) })}</p>
      </div>
    </div>
  );
}
