import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { addNote, ApiError, fetchAiState, fetchIncidents, fetchSession, openIncident, setCategory, setFact, signOut, type Incident, type IncidentView, type Session } from "./api";
import { setLanguage } from "./i18n";
import type { Change } from "./Understanding";
import { IncidentDetail, placeText, useCategoryLabel } from "./IncidentDetail";

export function errorKey(e: unknown): string {
  const status = e instanceof ApiError ? e.status : -1;
  return status === 0 ? "error.network" : status === 401 ? "error.session" : status === 404 ? "error.not_found" : "error.server";
}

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
  const load = useCallback(async () => {
    setBusy(true);
    try {
      setRows(await fetchIncidents());
      setAt(new Date());
      setError(null);
    } catch (e) {
      setError(errorKey(e)); // the last list stays on screen with its time
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => void load(), [load]);
  const time = (d: Date) => d.toLocaleTimeString(i18n.language === "te" ? "te-IN" : "en-IN", { timeZone: "Asia/Kolkata" });
  return (
    <>
      <div className="r-bar">
        <h1>{t("incidents.title")}</h1>
        <button type="button" className="r-btn" onClick={() => void load()} disabled={busy || !online}>{t("incidents.refresh")}</button>
      </div>
      {at && <p className="r-muted" role="status">{t("incidents.updated", { time: time(at) })}</p>}
      {error && <Problem k={error} onRetry={() => void load()} />}
      {!rows && !error && <p role="status">{t("app.loading")}</p>}
      {rows?.length === 0 && <p className="r-card">{t("incidents.empty")}</p>}
      <ul className="r-list">
        {rows?.map((i) => (
          <li key={i.incidentId}>
            <a className="r-card r-row" href={`#/incident/${i.incidentId}`}>
              <strong>{category(i.data.category)}</strong>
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
  const open = useCallback(async (why?: string) => {
    purpose.current = why;
    setBusy(true);
    try {
      setView(await openIncident(id, why));
      setError(null);
    } catch (e) {
      setError(errorKey(e));
    } finally {
      setBusy(false);
    }
  }, [id]);
  // while the AI reads the call, ask only for its state; open the incident again once it has finished
  const waiting = online && (view?.aiState === "PENDING" || view?.aiState === "RUNNING");
  useEffect(() => {
    if (!waiting) return;
    let left = 30;
    const timer = setInterval(() => {
      if (--left < 0) return clearInterval(timer);
      fetchAiState(id).then((s) => {
        if (s === "PENDING" || s === "RUNNING") return;
        clearInterval(timer);
        void open(purpose.current);
      }, () => undefined);
    }, 2000);
    return () => clearInterval(timer);
  }, [waiting, id, open]);
  const change = async (c: Change) => {
    setBusy(true);
    try {
      await (c.kind === "category" ? setCategory(id, c.category) : c.kind === "fact" ? setFact(id, c.name, c.action, c.value) : addNote(id, c.text));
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
      {error && <Problem k={error} onRetry={error === "error.not_found" ? undefined : () => void open()} />}
      {!view && !error && <p role="status">{t("app.loading")}</p>}
      {view && <IncidentDetail incident={view} busy={busy || !online} onPurpose={(p) => void open(p)} onChange={change} />}
    </>
  );
}

export default function App() {
  const { t, i18n } = useTranslation();
  const online = useOnline();
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [incident, setIncident] = useState(idFromHash);
  const main = useRef<HTMLElement>(null);
  const load = useCallback(() => {
    setError(null);
    fetchSession().then(setSession, (e) => setError(errorKey(e)));
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    const f = () => {
      setIncident(idFromHash());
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
          : onlyAdmin ? <p className="r-card">{t("incidents.admin_only")}</p>
          : incident ? <IncidentPage key={incident} id={incident} online={online} />
          : <IncidentList online={online} />}
      </main>
    </>
  );
}
