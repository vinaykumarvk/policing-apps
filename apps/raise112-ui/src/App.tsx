import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { addNote, errorKey, fetchChanges, fetchIncidents, fetchSession, fetchState, openIncident, setCategory, setColour, setFact, signOut, type Incident, type IncidentView, type Session } from "./api";
import { setLanguage } from "./i18n";
import { Nearby, nearbyKey } from "./Nearby";
import { ScoreLine, RiskLine } from "./Score";
import { ScoreRules } from "./ScoreRules";
import type { Change } from "./Understanding";
import { IncidentDetail, placeText, useCategoryLabel } from "./IncidentDetail";

const idFromHash = () => /^#\/incident\/([0-9a-f-]{36})$/.exec(window.location.hash)?.[1] ?? null;

function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  useEffect(() => {
    const f = () => setOnline(navigator.onLine !== false);
    window.addEventListener("online", f);
    window.addEventListener("offline", f);
    return () => {
      window.removeEventListener("online", f);
      window.removeEventListener("offline", f);
    };
  }, []);
  return online;
}

const EVERY_MS = 3000;
/** Asks every few seconds whether something changed. True when that has failed for a while: then the page may be out of date. */
function useWatch(on: boolean, look: () => Promise<void>): boolean {
  const [lost, setLost] = useState(false);
  const latest = useRef(look);
  latest.current = look;
  useEffect(() => {
    if (!on) return;
    let failed = 0;
    let running = false;
    const timer = setInterval(() => {
      if (running || document.hidden) return;
      running = true;
      latest.current().then(() => (failed = 0), () => failed++).finally(() => {
        running = false;
        setLost(failed >= 3);
      });
    }, EVERY_MS);
    return () => clearInterval(timer);
  }, [on]);
  return lost;
}

function Problem({ k, onRetry }: { k: string; onRetry?: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="r-card" role="alert">
      <p>{t(k)}</p>
      {onRetry && <button type="button" className="r-btn" onClick={onRetry}>{t("app.retry")}</button>}
    </div>
  );
}

function IncidentList({ online }: { online: boolean }) {
  const { t, i18n } = useTranslation();
  const category = useCategoryLabel();
  const [rows, setRows] = useState<Incident[] | null>(null);
  const [at, setAt] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seen = useRef("");
  const load = useCallback(async (known?: string) => {
    if (!known) setBusy(true);
    try {
      const mark = known ?? (await fetchChanges()); // first the mark, then the list: a change in between is found next time
      setRows(await fetchIncidents());
      seen.current = mark;
      setAt(new Date());
      setError(null);
    } catch (e) {
      setError(errorKey(e)); // the last list stays on screen with its time
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => void load(), [load]);
  const lost = useWatch(online, async () => {
    const mark = await fetchChanges();
    if (mark !== seen.current) await load(mark);
  });
  const time = (d: Date) => d.toLocaleTimeString(i18n.language === "te" ? "te-IN" : "en-IN", { timeZone: "Asia/Kolkata" });
  return (
    <>
      <div className="r-bar">
        <h1>{t("incidents.title")}</h1>
        <button type="button" className="r-btn" onClick={() => void load()} disabled={busy || !online}>{t("incidents.refresh")}</button>
      </div>
      {at && <p className="r-muted">{t("incidents.updated", { time: time(at) })}. {t("incidents.order")}</p>}
      {lost && <p className="r-warning" role="alert">{t("app.lost")}</p>}
      {error && <Problem k={error} onRetry={() => void load()} />}
      {!rows && !error && <p role="status">{t("app.loading")}</p>}
      {rows?.length === 0 && <p className="r-card">{t("incidents.empty")}</p>}
      <ul className="r-list">
        {rows?.map((i) => (
          <li key={i.incidentId}>
            <a className="r-card r-row" href={`#/incident/${i.incidentId}`}>
              <strong>{category(i.data.category)}</strong>
              {i.data.score ? <ScoreLine score={i.data.score} /> : i.data.risk && <RiskLine risk={i.data.risk} />}
              <span>{placeText(i.data.place, (metres) => t("field.accuracy", { metres })) ?? t("field.not_known")}</span>
              <span className="r-muted">{time(new Date(i.receivedAt))}</span>
              {i.data.weapon && <span className="r-tag">{t("field.weapon")}: {i18n.exists(`value.${i.data.weapon}`) ? t(`value.${i.data.weapon}`) : i.data.weapon}</span>}
            </a>
          </li>
        ))}
      </ul>
    </>
  );
}

function IncidentPage({ id, online }: { id: string; online: boolean }) {
  const { t } = useTranslation();
  const [view, setView] = useState<IncidentView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const opened = useRef<string | null>(null);
  const purpose = useRef<string | undefined>(undefined); // kept, so that a refresh does not hide what was opened with a reason
  const open = useCallback(async (why?: string, quiet = false) => {
    purpose.current = why;
    if (!quiet) setBusy(true);
    try {
      setView(await openIncident(id, why));
      setError(null);
    } catch (e) {
      setError(errorKey(e));
    } finally {
      setBusy(false);
    }
  }, [id]);
  // the AI, the sources and other officers change an incident while it is open: open it again when that happens
  const lost = useWatch(online && !!view && !busy, async () => {
    if ((await fetchState(id)).changedAt !== view?.changedAt) await open(purpose.current, true);
  });
  const change = async (c: Change) => {
    setBusy(true);
    try {
      await (c.kind === "category" ? setCategory(id, c.category) : c.kind === "fact" ? setFact(id, c.name, c.action, c.value) : c.kind === "colour" ? setColour(id, c.band, c.reason) : addNote(id, c.text));
    } catch (e) {
      setError(errorKey(e)); // what was typed stays on screen
      setBusy(false);
      return false;
    }
    await open(purpose.current);
    return true;
  };
  useEffect(() => {
    if (opened.current === id) return; // every opening is recorded, so never ask twice for one
    opened.current = id;
    void open();
  }, [id, open]);
  return (
    <>
      <div className="r-bar">
        <a className="r-btn" href="#/">{t("incidents.back")}</a>
        <button type="button" className="r-btn" onClick={() => void open(purpose.current)} disabled={busy || !online}>{t("incidents.refresh")}</button>
      </div>
      <p className="r-muted">{t("incidents.view_logged")}</p>
      {lost && <p className="r-warning" role="alert">{t("app.lost")}</p>}
      {error && <Problem k={error} onRetry={error === "error.not_found" ? undefined : () => void open()} />}
      {!view && !error && <p role="status">{t("app.loading")}</p>}
      {view && <IncidentDetail incident={view} busy={busy || !online} onPurpose={(p) => void open(p)} onChange={change} />}
      {view && nearbyKey(view) && <Nearby key={nearbyKey(view)} id={id} online={online} />}
    </>
  );
}

export default function App() {
  const { t, i18n } = useTranslation();
  const online = useOnline();
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [incident, setIncident] = useState(idFromHash);
  const [rulesPage, setRulesPage] = useState(() => window.location.hash === "#/rules");
  const main = useRef<HTMLElement>(null);
  const load = useCallback(() => {
    setError(null);
    fetchSession().then(setSession, (e) => setError(errorKey(e)));
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    const f = () => {
      setIncident(idFromHash());
      setRulesPage(window.location.hash === "#/rules");
      main.current?.focus();
    };
    window.addEventListener("hashchange", f);
    return () => window.removeEventListener("hashchange", f);
  }, []);
  const onlyAdmin = session?.roles.length === 1 && session.roles[0] === "administrator";
  return (
    <>
      {/* a button, not #main: the hash is the page address */}
      <button type="button" className="r-skip" onClick={() => main.current?.focus()}>{t("app.skip")}</button>
      <header className="r-header">
        <a className="r-brand" href="#/">{t("app.brand")}</a>
        <nav aria-label={t("app.brand")}>
          <button type="button" className="r-btn" aria-label={t("app.language")} onClick={() => setLanguage(i18n.language === "te" ? "en" : "te")}>
            {i18n.language === "te" ? "English" : "తెలుగు"}
          </button>
          {session?.roles.includes("administrator") && !onlyAdmin && <a className="r-btn" href="#/rules">{t("rules.title")}</a>}
          <a className="r-btn" href="/">{t("app.all_apps")}</a>
          <button type="button" className="r-btn" onClick={() => void signOut()}>{t("app.sign_out")}</button>
        </nav>
      </header>
      <p className="r-demo">{t("app.demo_banner")}</p>
      {!online && <p className="r-warning" role="status">{t("app.offline")}</p>}
      <main ref={main} tabIndex={-1}>
        {error ? <Problem k={error} onRetry={load} />
          : !session ? <p role="status">{t("app.loading")}</p>
          : session.roles.length === 0 ? <Problem k="app.no_role" />
          : onlyAdmin || (rulesPage && session.roles.includes("administrator")) ? <ScoreRules online={online} />
          : incident ? <IncidentPage key={incident} id={incident} online={online} />
          : <IncidentList online={online} />}
      </main>
    </>
  );
}
