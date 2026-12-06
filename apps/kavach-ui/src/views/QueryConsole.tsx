// SCR-002 Query console (UX handoff SCR-002; LLD FR-004 §12; AC-UX-004..007; AT-FR004-E01..E07). Mobile-first: one
// column with a sticky input bar (safe-area) and Recent questions in a bottom sheet; ≥ 48rem two columns with the
// history list on the left. Every string comes from t() (en + te). The console never decides scope: it shows what the
// API returns for the caller's own session.
// FR-005 (SCR-003): the trace drawer's state lives in the URL (`#/query?trace=<queryId>&source=<n>`) so Back closes
// it; Esc / Close go back too and focus returns to the opener (AC-UX-008). Trace data comes from the loaded response
// (a rejected question's steps are read from GET /query/{id}).
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { askKavach, awaitQueryResult, fetchHistory, fetchQuery, isProvisional, setCacheOwner, type AskResult, type HistoryItem, type QueryResponse, type Route } from "../api/query";
import { track } from "../analytics";
import { RetrievalTrace, type TraceData } from "../components/RetrievalTrace";
import { KavachAnswerCard } from "../components/query/KavachAnswerCard";
import { QueryHistoryList } from "../components/query/QueryHistoryList";
import { SyntheticDataBadge } from "../components/query/RouteBadge";
import "./QueryConsole.css";

const MIN = 3;
const MAX = 1000;
const WARN_AT = 900;
const STEP_MS = 3000;
const STILL_WORKING_MS = 8000;
const STEPS = ["query.step_route", "query.step_sql", "query.step_run", "query.step_explain"] as const;
const ROUTES: ReadonlyArray<{ id: Route; key: string }> = [
  { id: "AUTO", key: "query.route_auto" },
  { id: "SQL", key: "query.route_sql" },
  { id: "DOCS", key: "query.route_docs" },
  { id: "BOTH", key: "query.route_both" },
];

/** withdrawn: provisional rows (AM-NFR1-ROWSFIRST) were shown and the question then failed */
interface Turn { id: number; question: string; result: AskResult | null; withdrawn?: boolean }

let turnSeq = 0;

interface TraceRequest { queryId: string; source: number | null }

/** `#/query?trace=<uuid>&source=<n>` → the drawer request, else null. */
export function traceFromHash(hash: string): TraceRequest | null {
  const q = hash.indexOf("?");
  if (!hash.startsWith("#/query") || q < 0) return null;
  const params = new URLSearchParams(hash.slice(q + 1));
  const queryId = params.get("trace");
  if (!queryId || !/^[0-9a-zA-Z-]{1,64}$/.test(queryId)) return null;
  const n = Number(params.get("source"));
  return { queryId, source: Number.isInteger(n) && n > 0 ? n : null };
}

function toTraceData(body: QueryResponse, rejectedReason?: string | null): TraceData {
  return {
    queryId: body.queryId,
    route: body.route,
    routeReason: body.routeReason ?? null,
    trace: body.trace ?? [],
    citations: body.outcome === "QUERY_REJECTED" || rejectedReason ? [] : body.citations ?? [],
    latencyMs: body.latencyMs ?? 0,
    rejectedReason: rejectedReason ?? (body.outcome === "QUERY_REJECTED" ? "PARSE_ERROR" : null),
  };
}

export interface QueryConsoleProps {
  /** the signed-in user (owner of the offline cache) */
  userId: string;
  online: boolean;
  /** a 401 from the API ends the session in the shell (full-page notice, never a login form) */
  onSessionEnded: () => void;
}

export default function QueryConsole({ userId, online, onSessionEnded }: QueryConsoleProps): JSX.Element {
  const { t } = useTranslation();
  setCacheOwner(userId);
  const [turns, setTurns] = useState<Turn[]>([]);
  // FR-011 SCR-008 pendency drill-down: #/query?q=<prefilled question> (never auto-submitted)
  const [draft, setDraft] = useState(() => {
    const i = window.location.hash.indexOf("?");
    const q = i >= 0 ? new URLSearchParams(window.location.hash.slice(i + 1)).get("q") : null;
    return q ? q.slice(0, MAX) : "";
  });
  const [invalid, setInvalid] = useState(false);
  const [pending, setPending] = useState(false);
  const [step, setStep] = useState(0);
  const [stillWorking, setStillWorking] = useState(false);
  const [announce, setAnnounce] = useState("");
  const [route, setRoute] = useState<Route>("AUTO");
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [rateLimitedUntil, setRateLimitedUntil] = useState(0);
  const [, setTick] = useState(0);
  const [history, setHistory] = useState<{ items: HistoryItem[]; savedAt: string | null }>({ items: [], savedAt: null });
  const [sheetOpen, setSheetOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const recentBtnRef = useRef<HTMLButtonElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const [traceReq, setTraceReq] = useState<TraceRequest | null>(() => traceFromHash(window.location.hash));
  const [fetchedTraces, setFetchedTraces] = useState<Record<string, TraceData>>({});
  const traceOpener = useRef<HTMLElement | null>(null);
  const tracePushed = useRef(false);
  const ids = { input: useId(), count: useId(), error: useId(), options: useId(), historyDesk: useId(), historySheet: useId(), sheet: useId() };

  const loadHistory = useCallback(async () => {
    const r = await fetchHistory();
    if ("error" in r) {
      if (r.error.status === 401) onSessionEnded();
      return;
    }
    setHistory({ items: r.items, savedAt: r.offline ? r.savedAt : null });
  }, [onSessionEnded]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory, online]);

  // progress text: one step every 3 s; after 8 s "still working" once (polite live region)
  useEffect(() => {
    if (!pending) return undefined;
    setStep(0);
    setStillWorking(false);
    setAnnounce(t(STEPS[0]));
    const timers: number[] = [];
    for (let i = 1; i < STEPS.length; i++) {
      timers.push(window.setTimeout(() => {
        setStep(i);
        setAnnounce(t(STEPS[i]));
      }, i * STEP_MS));
    }
    timers.push(window.setTimeout(() => {
      setStillWorking(true);
      setAnnounce(t("query.still_working"));
      timers.forEach((x) => window.clearTimeout(x));
    }, STILL_WORKING_MS));
    return () => timers.forEach((x) => window.clearTimeout(x));
  }, [pending, t]);

  // rate-limit countdown re-renders so Ask re-enables when Retry-After has passed
  useEffect(() => {
    if (rateLimitedUntil <= Date.now()) return undefined;
    const h = window.setInterval(() => {
      setTick((n) => n + 1);
      if (Date.now() >= rateLimitedUntil) window.clearInterval(h);
    }, 1000);
    return () => window.clearInterval(h);
  }, [rateLimitedUntil]);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [turns, pending]);

  const rateLimited = rateLimitedUntil > Date.now();
  const disabledReason = !online ? t("common.offline_action_disabled") : null;
  const askDisabled = pending || !online || rateLimited;

  const submit = useCallback(async (raw: string) => {
    const question = raw.trim();
    if (question.length < MIN || question.length > MAX) {
      setInvalid(true);
      textareaRef.current?.focus();
      return;
    }
    if (pending || !online || rateLimitedUntil > Date.now()) return;
    setInvalid(false);
    const id = ++turnSeq;
    setTurns((prev) => [...prev, { id, question, result: null }]);
    setDraft("");
    setPending(true);
    let result = await askKavach(question, { route });
    let withdrawn = false;
    if (result.ok && isProvisional(result.body)) {
      // AM-NFR1-ROWSFIRST (proposed): rows now, labelled as pending; the answer (or the failure) replaces them
      const provisional = result;
      setTurns((prev) => prev.map((x) => (x.id === id ? { ...x, result: provisional } : x)));
      setAnnounce(t("query.rows_ready_announce"));
      result = await awaitQueryResult(result.body.queryId);
      withdrawn = !result.ok;
    }
    setPending(false);
    if (!result.ok && result.error.status === 401) {
      onSessionEnded();
      return;
    }
    if (!result.ok && result.error.code === "RATE_LIMITED") setRateLimitedUntil(Date.now() + (result.error.retryAfterS ?? 60) * 1000);
    const final = result;
    setTurns((prev) => prev.map((x) => (x.id === id ? { ...x, result: final, withdrawn } : x)));
    if (result.ok) {
      const first = (result.body.answer ?? "").split(/(?<=[.!?।])\s/)[0] ?? "";
      setAnnounce(`${t("query.answer_ready")}. ${first}`);
      void loadHistory();
    } else {
      setAnnounce(withdrawn ? t("query.rows_withdrawn") : "");
    }
    textareaRef.current?.focus();
  }, [loadHistory, onSessionEnded, online, pending, rateLimitedUntil, route, t]);

  const rephrase = (question: string) => {
    setDraft(question);
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const openHistory = async (item: HistoryItem) => {
    setSheetOpen(false);
    const result = await fetchQuery(item.queryId);
    if (!result.ok && result.error.status === 401) {
      onSessionEnded();
      return;
    }
    setTurns((prev) => [...prev, { id: ++turnSeq, question: item.question, result }]);
  };

  // bottom sheet: Escape closes, focus returns to the Recent button
  useEffect(() => {
    if (!sheetOpen) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSheetOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sheetOpen]);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !sheetOpen) recentBtnRef.current?.focus();
    wasOpen.current = sheetOpen;
  }, [sheetOpen]);

  // ── trace drawer (URL state) ──
  useEffect(() => {
    const onHash = () => {
      const next = traceFromHash(window.location.hash);
      if (!next) tracePushed.current = false;
      setTraceReq(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const traceData: TraceData | null = (() => {
    if (!traceReq) return null;
    if (fetchedTraces[traceReq.queryId]) return fetchedTraces[traceReq.queryId];
    for (const turn of turns) {
      if (turn.result?.ok && turn.result.body.queryId === traceReq.queryId) return toTraceData(turn.result.body);
    }
    return null;
  })();

  // a bookmarked / reloaded trace URL: read the stored response once
  useEffect(() => {
    if (!traceReq || traceData) return;
    let live = true;
    void fetchQuery(traceReq.queryId).then((r) => {
      if (!live) return;
      if (r.ok) setFetchedTraces((m) => ({ ...m, [r.body.queryId]: toTraceData(r.body) }));
      else if (r.error.status === 401) onSessionEnded();
    });
    return () => {
      live = false;
    };
  }, [traceReq, traceData, onSessionEnded]);

  const wasTraceOpen = useRef(false);
  useEffect(() => {
    const open = Boolean(traceReq && traceData);
    if (wasTraceOpen.current && !traceReq) {
      const el = traceOpener.current;
      if (el && el.isConnected) el.focus();
    }
    wasTraceOpen.current = open;
  }, [traceReq, traceData]);

  const openTrace = async (turn: Turn, from: "button" | "citation", n: number | null, opener: HTMLElement) => {
    const r = turn.result;
    if (!r) return;
    let queryId: string;
    if (r.ok) {
      queryId = r.body.queryId;
    } else {
      if (!r.error.queryId) return;
      queryId = r.error.queryId;
      if (!fetchedTraces[queryId]) {
        const got = await fetchQuery(queryId);
        if (!got.ok) {
          if (got.error.status === 401) onSessionEnded();
          return;
        }
        setFetchedTraces((m) => ({ ...m, [queryId]: toTraceData(got.body, r.error.reason ?? "PARSE_ERROR") }));
      }
    }
    traceOpener.current = opener;
    track({ name: "trace_opened", query_id: queryId, from });
    if (from === "citation" && n !== null) track({ name: "citation_opened", query_id: queryId, n });
    tracePushed.current = true;
    window.location.hash = `#/query?trace=${encodeURIComponent(queryId)}${n !== null ? `&source=${n}` : ""}`;
  };

  const closeTrace = useCallback(() => {
    if (tracePushed.current) {
      tracePushed.current = false;
      window.history.back();
      return;
    }
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#/query`);
    setTraceReq(null);
  }, []);

  const length = draft.trim().length;
  const examples = ["query.example_1", "query.example_2", "query.example_3"];

  return (
    <div className="kv-q">
      <div className="kv-q__intro">
        <p className="kv-q__subtitle">{t("query.subtitle")}</p>
        <SyntheticDataBadge />
      </div>

      <div className="kv-q__layout">
        <aside className="kv-q__aside" aria-labelledby={ids.historyDesk}>
          <QueryHistoryList items={history.items} savedAt={history.savedAt} onOpen={(it) => void openHistory(it)} headingId={ids.historyDesk} />
        </aside>

        <div className="kv-q__main">
          <div className="kv-q__recent">
            <button ref={recentBtnRef} type="button" className="kv-btn kv-btn--secondary" aria-expanded={sheetOpen} aria-controls={ids.sheet} onClick={() => setSheetOpen(true)}>
              {t("query.recent")}
            </button>
          </div>

          <section className="kv-q__stream" aria-label={t("query.title")}>
            {turns.length === 0 && !pending ? (
              <div className="kv-q-empty">
                <svg className="kv-q-empty__icon" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-4.35-4.35" />
                </svg>
                <h2 className="kv-q-empty__title">{t("query.empty_title")}</h2>
                <p className="kv-q-empty__body">{t("query.empty_body")}</p>
                <ul className="kv-q-empty__examples">
                  {examples.map((k) => (
                    <li key={k}>
                      <button
                        type="button"
                        className="kv-btn kv-btn--secondary kv-q-example"
                        onClick={() => {
                          setDraft(t(k));
                          setInvalid(false);
                          textareaRef.current?.focus();
                        }}
                      >
                        {t(k)}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {turns.map((turn) => (
              <div key={turn.id} className="kv-q-turn">
                <div className="kv-q-bubble">
                  <span className="kv-q-sr">{t("query.your_question")}</span>
                  <p className="kv-q-bubble__text">{turn.question}</p>
                </div>
                {turn.result ? (
                  <KavachAnswerCard
                    question={turn.question}
                    result={turn.result}
                    onRetry={(q) => void submit(q)}
                    onRephrase={rephrase}
                    disabled={askDisabled}
                    onOpenTrace={(from, n, el) => void openTrace(turn, from, n, el)}
                    withdrawn={turn.withdrawn}
                  />
                ) : (
                  <div className="kv-q-card kv-q-card--loading" aria-hidden="true">
                    <div className="kv-q-skeleton" />
                    <div className="kv-q-skeleton kv-q-skeleton--short" />
                    <p className="kv-q-card__step">{stillWorking ? t("query.still_working") : t(STEPS[step])}</p>
                  </div>
                )}
              </div>
            ))}
            <div ref={endRef} />
          </section>

          <p className="kv-q-sr" aria-live="polite" role="status">
            {announce}
          </p>

          <form
            className="kv-q-bar"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void submit(draft);
            }}
          >
            <div className="kv-q-bar__options">
              <button type="button" className="kv-btn kv-btn--ghost kv-q-bar__more" aria-expanded={optionsOpen} aria-controls={ids.options} onClick={() => setOptionsOpen((v) => !v)}>
                {t("query.more_options")}
              </button>
              <div id={ids.options} hidden={!optionsOpen} className="kv-q-seg-wrap">
                <span className="kv-q-seg__label" id={`${ids.options}-label`}>
                  {t("query.answer_from")}
                </span>
                <div className="kv-q-seg" role="group" aria-labelledby={`${ids.options}-label`}>
                  {ROUTES.map((r) => (
                    <button key={r.id} type="button" className="kv-q-seg__btn" aria-pressed={route === r.id} onClick={() => setRoute(r.id)}>
                      {t(r.key)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <label className="kv-q-bar__label" htmlFor={ids.input}>
              {t("query.input_label")}
            </label>
            <div className="kv-q-bar__row">
              <textarea
                ref={textareaRef}
                id={ids.input}
                className="kv-q-bar__input"
                rows={2}
                maxLength={MAX}
                value={draft}
                placeholder={t("query.placeholder")}
                aria-invalid={invalid}
                aria-describedby={`${ids.count}${invalid ? ` ${ids.error}` : ""}`}
                onChange={(e) => {
                  setDraft(e.target.value);
                  if (invalid) setInvalid(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void submit(draft);
                  }
                }}
              />
              <button type="submit" className="kv-btn kv-btn--primary kv-q-bar__ask" disabled={askDisabled}>
                {t("query.ask")}
              </button>
            </div>
            <div className="kv-q-bar__meta">
              <span id={ids.count} className={`kv-q-bar__count${length >= WARN_AT ? " kv-q-bar__count--warn" : ""}`}>
                {t("query.char_count", { count: length })}
              </span>
              {disabledReason ? <span className="kv-q-bar__disabled" role="status">{disabledReason}</span> : null}
            </div>
            {invalid ? (
              <p id={ids.error} className="kv-q-bar__error" role="alert">
                {t("query.validation_length")}
              </p>
            ) : null}
          </form>
        </div>
      </div>

      {traceReq && traceData ? (
        <RetrievalTrace data={traceData} source={traceReq.source} online={online} onClose={closeTrace} onSessionEnded={onSessionEnded} />
      ) : null}

      {sheetOpen ? (
        <div className="kv-q-sheet-backdrop" onClick={() => setSheetOpen(false)}>
          <div id={ids.sheet} className="kv-q-sheet" role="dialog" aria-modal="true" aria-labelledby={ids.historySheet} onClick={(e) => e.stopPropagation()}>
            <div className="kv-q-sheet__head">
              <button type="button" className="kv-icon-btn" aria-label={t("common.close")} onClick={() => setSheetOpen(false)} autoFocus>
                <svg viewBox="0 0 24 24" aria-hidden="true" width="20" height="20">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
            <QueryHistoryList items={history.items} savedAt={history.savedAt} onOpen={(it) => void openHistory(it)} headingId={ids.historySheet} />
          </div>
        </div>
      ) : null}
    </div>
  );
}
