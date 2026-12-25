import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { flushSync } from "react-dom";
import { addNote, ApiError, BANDS, errorKey, fetchChanges, fetchIncidents, fetchSession, fetchState, openIncident, setCategory, setColour, setFact, signOut, type Incident, type IncidentView, type Session } from "./api";
import { setLanguage, when } from "./i18n";
import { useSteadyTaps } from "./still";
import { LikelyRoutes, PatrolUnits, VehicleSearch } from "./Field";
import { CameraLeads, SuspectLeads } from "./Leads";
import { Nearby, nearbyKey } from "./Nearby";
import { ScoreLine, RiskLine } from "./Score";
import { Retention } from "./Retention";
import { ScoreRules } from "./ScoreRules";
import type { Change } from "./Understanding";
import { IncidentDetail, placeText, useCategoryLabel } from "./IncidentDetail";
import { useLive, type Live } from "./live";
import { CommandCentre } from "./views/CommandCentre";
import { Cards } from "./views/Cards";
import { Head } from "./views/Head";
import { fits, ListTools, UnitLine, watchesOver, type Show } from "./views/ListTools";
import { Responder } from "./views/Responder";
import { Investigation } from "./views/Investigation";
import { goTo, Screen, screenOf, type Parts, type Tab } from "./views/Screen";
import { Team } from "./views/Team";
import { useWatch } from "./watch";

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

/** the server decides; this only shows the way there */
const COMMAND_ROLES = ["supervisor", "command_centre"];
const EVERY_MS = 3000;
/** between two looks when messages come in a row. The list costs two requests: two open windows must stay below 100 a minute, and a first score must show within 5 seconds */
const GAP_MS = { list: 3000, incident: 1000 };

const colourOf = (i: Incident) => i.data.risk?.band ?? i.data.score?.inUse;
const rankOf = (i: Incident) => { const b = colourOf(i); return b ? BANDS.length - BANDS.indexOf(b) : 0; };
interface Incidents {
  rows: Incident[] | null;
  /** when the list was last known to be right */
  at: Date | null;
  error: string | null;
  busy: boolean;
  lost: boolean;
  /** incidents that came in, or rose to, Red or Orange and were not opened yet */
  fresh: ReadonlySet<string>;
  /** the last such change, for the banner and the screen reader */
  urgent: Incident[];
  load: () => Promise<void>;
  /** the Refresh button: the officer has looked at the list, so its "new" marks go; not those of incidents the filter hides */
  refresh: (hidden: string[]) => void;
  seen: (id: string) => void;
  /** the officer has this incident open with this colour, so it is no news */
  known: (i: Incident) => void;
}
/** The list lives above the pages, so that a new Red also reaches an officer who has another incident open. */
function useIncidents(on: boolean, everyMs: number, live: Live): Incidents {
  const [rows, setRows] = useState<Incident[] | null>(null);
  const [at, setAt] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const mark = useRef("");
  const before = useRef<Map<string, number> | null>(null);
  const read = useCallback(async (known?: string) => {
    const m = known ?? (await fetchChanges()); // first the mark, then the list: a change in between is found next time
    const list = await fetchIncidents();
    const old = before.current;
    const rose = old ? list.filter((i) => rankOf(i) >= 3 && rankOf(i) > (old.get(i.incidentId) ?? 0)).map((i) => i.incidentId) : [];
    before.current = new Map(list.map((i) => [i.incidentId, rankOf(i)]));
    mark.current = m;
    setRows(list);
    if (rose.length) setFresh((f) => new Set([...f, ...rose]));
  }, []);
  const load = useCallback(async () => {
    setBusy(true);
    try {
      await read();
      setAt(new Date());
      setError(null);
    } catch (e) {
      setError(errorKey(e)); // the last list stays on screen with its time
    } finally {
      setBusy(false);
    }
  }, [read]);
  useEffect(() => {
    if (on) void load();
  }, [on, load]);
  const lost = useWatch({ on, everyMs, gapMs: Math.max(GAP_MS.list, everyMs - 1000), live }, async () => {
    const m = await fetchChanges();
    if (m !== mark.current) await read(m);
    setAt(new Date());
    setError(null);
  });
  const seen = useCallback((id: string) => setFresh((f) => (f.has(id) ? new Set([...f].filter((x) => x !== id)) : f)), []);
  const known = useCallback((i: Incident) => void before.current?.set(i.incidentId, rankOf(i)), []);
  return { rows, at, error, busy, lost, fresh, urgent: rows?.filter((i) => fresh.has(i.incidentId)) ?? [], load, refresh: (hidden) => { setFresh((f) => new Set(hidden.filter((id) => f.has(id)))); void load(); }, seen, known };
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

const STILL_MS = 600;
/** from here on the server names no units: the place is too rough (TOO_ROUGH_M there) */
const ROUGH_M = 3000;
function IncidentList({ online, list, show, onShow }: { online: boolean; list: Incidents; show: Show; onShow: (s: Show) => void }) {
  const { t, i18n } = useTranslation();
  const category = useCategoryLabel();
  const { rows, at, error, busy, lost, fresh, load, refresh } = list;
  const over = watchesOver(rows);
  const shown = over ? rows?.filter(fits(show)) : rows;
  // a tap just after the rows moved was meant for the row that was there before; messages above the list move it too
  const moved = useRef(0);
  const box = useRef<HTMLUListElement>(null);
  const places = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const now = new Map(Array.from(box.current?.children ?? [] as Element[]).map((li) => [(li as HTMLElement).dataset.id!, (li as HTMLElement).offsetTop]));
    if ([...now].some(([id, top]) => places.current.has(id) && places.current.get(id) !== top)) moved.current = Date.now();
    places.current = now;
  });
  return (
    <>
      <div className="r-bar">
        <h1>{t("incidents.title")}</h1>
        <button type="button" className="r-btn" onClick={() => refresh(rows?.filter((i) => !shown!.includes(i)).map((i) => i.incidentId) ?? [])} disabled={busy || !online}>{t("incidents.refresh")}</button>
      </div>
      {at && <p className="r-muted">{t("incidents.updated", { time: when(at) })}. {t("incidents.order")}</p>}
      {lost && <p className="r-warning" role="alert">{t("app.lost")}</p>}
      {error && <Problem k={error} onRetry={() => void load()} />}
      {!rows && !error && <p role="status">{t("app.loading")}</p>}
      {rows?.length === 0 && <p className="r-card">{t("incidents.empty")}</p>}
      {over && <ListTools rows={rows!} show={show} onShow={onShow} />}
      {!!rows?.length && shown?.length === 0 && <p className="r-card">{t("list.empty")}</p>}
      <ul ref={box} className="r-list">
        {shown?.map((i) => (
          <li key={i.incidentId} data-id={i.incidentId}>
            <a className="r-card r-row" href={`#/incident/${i.incidentId}`} onClick={(e) => { if (e.detail > 0 && Date.now() - moved.current < STILL_MS) e.preventDefault(); }}>
              {fresh.has(i.incidentId) && <span className="r-new">{t("incidents.new")}</span>}
              <strong>{category(i.data.category)}</strong>
              {i.data.score ? <ScoreLine score={i.data.score} /> : i.data.risk && <RiskLine risk={i.data.risk} />}
              <span>{placeText(i.data.place, (metres) => t("field.accuracy", { metres })) ?? t("field.not_known")}</span>
              <span className="r-muted">{when(i.receivedAt)}</span>
              {i.seen && <span className="r-tag">{t("watch.seen", { registration: i.seen.registration, time: when(i.seen.seenAt) })}</span>}
              <UnitLine incident={i} />
              {i.data.weapon && <span className="r-tag">{t("field.weapon")}: {i18n.exists(`value.${i.data.weapon}`) ? t(`value.${i.data.weapon}`) : i.data.weapon}</span>}
            </a>
          </li>
        ))}
      </ul>
    </>
  );
}

/** The last sighting of each watched vehicle. */
const newestSightings = (v: IncidentView) =>
  (v.watches ?? []).flatMap((w) => (w.sightings[0] && !w.ended ? [{ ...w.sightings[0], registration: w.registration, key: `${w.watchId} ${w.sightings[0].seenAt}` }] : [])).sort((a, b) => (a.seenAt < b.seenAt ? 1 : -1));
const gone = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 403);

function IncidentPage({ id, online, live, say, onTitle, onSeen }: { id: string; online: boolean; live: Live; say: (text: string) => void; onTitle: (mark: string) => void; onSeen: (i: Incident) => void }) {
  const { t } = useTranslation();
  const [view, setView] = useState<IncidentView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notSaved, setNotSaved] = useState<string | null>(null); // stays until the next attempt, whatever else happens
  const [busy, setBusy] = useState(false);
  const opened = useRef<string | null>(null);
  const turn = useRef(0);
  const here = useRef(true); // an answer that comes after the officer has left must not count as seen
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const panels = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<Tab>("call");
  const checked = useRef(new Date()); // when the page was last known to be right
  const [ignored, setIgnored] = useState(0);
  const steady = useSteadyTaps(panels, !!view, () => {
    setIgnored(Date.now());
    say(t("app.tap_ignored"));
  });
  useEffect(() => {
    if (!ignored) return;
    const timer = setTimeout(() => setIgnored(0), 4000);
    return () => clearTimeout(timer);
  }, [ignored]);
  const [closed, setClosed] = useState(""); // the sightings whose strip the officer has closed
  const colour = useRef<string | undefined>(undefined);
  const hit = useRef(new Set<string>());
  const openedAt = useRef(0);
  const failed = useRef(false); // the last opening
  const open = useCallback(async (quiet = false) => {
    openedAt.current = Date.now();
    const mine = ++turn.current;
    if (!quiet) setBusy(true);
    try {
      const v = await openIncident(id);
      if (mine !== turn.current || !here.current) return; // a later opening has newer facts
      setView(v);
      failed.current = false;
      checked.current = new Date();
      onSeen(v);
      setError(null);
      const hits = newestSightings(v);
      const fresh = hits.filter((h) => !hit.current.has(h.key));
      hit.current = new Set(hits.map((h) => h.key));
      if (fresh.length) say(fresh.map((h) => t("watch.seen", { registration: h.registration, time: when(h.seenAt) })).join(" "));
      const band = colourOf(v);
      if (band && colour.current && band !== colour.current) say(t("incidents.risk_now", { band: t(`band.${band}`) }));
      colour.current = band;
    } catch (e) {
      if (mine !== turn.current) return;
      failed.current = true;
      setError(errorKey(e));
      if (gone(e)) setView(null);
      if (quiet) throw e;
    } finally {
      if (!quiet) setBusy(false);
    }
  }, [id, say, onSeen, t]);
  // the AI, the sources and other officers change an incident while it is open: open it again when that happens
  // a watched vehicle must show within 5 seconds (AC-VEH-1)
  const lost = useWatch({ on: online && !!view, everyMs: view?.watches?.some((w) => !w.ended) ? 1500 : EVERY_MS, gapMs: GAP_MS.incident, live, about: (ids) => ids.includes(id) }, async () => {
    let seenNow = false;
    try {
      const { changedAt, sightings } = await fetchState(id);
      seenNow = (sightings ?? 0) > (view?.sightings ?? 0);
      if (changedAt === view?.changedAt) {
        checked.current = new Date();
        return setError(null);
      }
    } catch (e) {
      if (!gone(e)) throw e;
      setView(null); // no longer this officer's work: nothing of it may stay on screen
      return setError("error.not_found");
    }
    // every opening is recorded and counts against the request limit
    const early = openedAt.current + (seenNow ? 2000 : 6000) - Date.now();
    if (early > 0) {
      if (failed.current) throw new Error("out of date"); // it has changed and cannot be read: that is no answer
      return early;
    }
    await open(true);
  });
  // the message is shown here, because the panel it belongs to goes when the page no longer allows it
  const [refused, setRefused] = useState(false);
  const refusedBy = (status: 403 | 404) => {
    if (status === 403) {
      setRefused(true);
      return void open();
    }
    turn.current++; // an opening under way must not bring it back
    setBusy(false);
    setView(null);
    setError("error.not_found");
  };
  const change = async (c: Change) => {
    setBusy(true);
    setNotSaved(null);
    let saved = true;
    try {
      await (c.kind === "category" ? setCategory(id, c.category) : c.kind === "fact" ? setFact(id, c.name, c.action, c.value) : c.kind === "colour" ? setColour(id, c.band, c.reason, c.seen) : addNote(id, c.text));
    } catch (e) {
      const unsure = e instanceof ApiError && [0, 502, 504].includes(e.status); // sent, but no readable answer: it may have been saved
      setNotSaved(unsure ? "error.maybe_saved" : errorKey(e)); // what was typed stays on screen
      saved = false;
      if (!unsure && !(e instanceof ApiError && e.code === "SCORE_CHANGED")) {
        setBusy(false);
        return false;
      }
    }
    await open();
    return saved;
  };
  useEffect(() => {
    if (opened.current === id) return; // every opening is recorded, so never ask twice for one
    opened.current = id;
    void open();
  }, [id, open]);
  const hits = view ? newestSightings(view) : [];
  const hitsKey = hits.map((h) => h.key).join();
  const title = hits.length > 0 && closed !== hitsKey ? t("watch.title_mark") : "";
  useEffect(() => {
    onTitle(title);
    return () => onTitle("");
  }, [title, onTitle]);
  const screen = screenOf(view?.via);
  const again = () => void open(true).catch(() => undefined);
  const parts = (v: IncidentView): Parts => {
    const p = { id, online, onRefused: refusedBy };
    const now = (about: string | undefined) => ({ about, changedAt: v.changedAt });
    if (screen === "responder") return { responder: <Responder incident={v} busy={busy || !online} onChange={change} /> };
    return {
      head: <Head incident={v} />,
      cards: v.insights && <Cards found={v.insights} onOpen={(to) => { flushSync(() => setTab(to)); goTo(to); }} />,
      call: <IncidentDetail incident={v} busy={busy || !online} onChange={change} under={screen} />,
      team: v.team && <Team id={id} incident={v} online={online} onChanged={again} />,
      leads: v.can?.leads && <SuspectLeads {...p} now={now(v.about?.leads)} />,
      patrol: v.can?.routes && <PatrolUnits {...p} now={now(v.about?.patrol)} mayDecide={!!v.can.dispatch} auto={screen === "dispatcher" && v.data.place?.latitude !== undefined && (v.data.place.accuracyM ?? 0) < ROUGH_M} decisions={v.decisions ?? []} onChanged={again} />,
      routes: v.can?.routes && <LikelyRoutes {...p} now={now(v.about?.routes)} />,
      vehicles: v.can?.vehicles && <VehicleSearch {...p} incident={v} onChanged={again} say={say} />,
      cameras: v.can?.cameras && <CameraLeads {...p} now={now(v.about?.cameras)} />,
      investigation: v.can?.investigate && <Investigation {...p} incident={v} active={screen === "workspace" ? tab === "investigation" : "ASK"} onChanged={again} />,
      nearby: nearbyKey(v) && <Nearby key={nearbyKey(v)} id={id} online={online} />,
    };
  };
  return (
    <>
      <div className="r-bar">
        <a className="r-btn" href="#/">{t("incidents.back")}</a>
        <button type="button" className="r-btn" onClick={() => void open()} disabled={busy || !online}>{t("incidents.refresh")}</button>
      </div>
      <h1 className="r-sr">{t("incidents.one")}</h1>
      <p className="r-muted">{t("incidents.view_logged")}</p>
      {notSaved && <p className="r-warning" role="alert">{notSaved !== "error.score_changed" && notSaved !== "error.maybe_saved" && `${t("error.not_saved")} `}{t(notSaved)}</p>}
      {refused && <p className="r-warning" role="alert">{t("error.forbidden")}</p>}
      {lost && <p className="r-warning" role="alert">{t("app.lost")} {t("app.last_right", { time: when(checked.current) })}</p>}
      {error && <Problem k={error} onRetry={error === "error.not_found" ? undefined : () => void open()} />}
      {!view && !error && <p role="status">{t("app.loading")}</p>}
      <div ref={panels} className="r-panels" onClickCapture={steady}>
        {view && <Screen name={screen} parts={parts(view)} open={tab} onTab={setTab} />}
      </div>
      {/* at the bottom edge, so that it is seen wherever the officer is on the page and moves nothing */}
      {(ignored > 0 || (hits.length > 0 && closed !== hitsKey)) && (
        <div className="r-seen">
          {ignored > 0 && <p><strong>{t("app.tap_ignored")}</strong></p>}
          {hits.length > 0 && closed !== hitsKey && (
            <div className="r-seen__row">
              <div>
                {hits.slice(0, 2).map((h) => <p key={h.key} className="r-line"><strong>{t("watch.strip", { registration: h.registration, time: when(h.seenAt) })}</strong>{h.from && ` ${t("watch.strip_where", { km: (h.from.distanceM / 1000).toFixed(1), direction: t(`dir.${h.from.direction}`) })}`}</p>)}
                {hits.length > 2 && <p className="r-line">{t("incidents.more", { n: hits.length - 2 })}</p>}
              </div>
              <button type="button" className="r-btn" aria-label={t("watch.close")} onClick={() => setClosed(hitsKey)}>×</button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

export default function App() {
  const { t, i18n } = useTranslation();
  const online = useOnline();
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [incident, setIncident] = useState(idFromHash);
  const [hash, setHash] = useState(() => window.location.hash);
  const rulesPage = hash === "#/rules";
  const main = useRef<HTMLElement>(null);
  const load = useCallback(() => {
    setError(null);
    fetchSession().then(setSession, (e) => setError(errorKey(e)));
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    const f = () => {
      setIncident(idFromHash());
      setHash(window.location.hash);
      main.current?.focus();
    };
    window.addEventListener("hashchange", f);
    return () => window.removeEventListener("hashchange", f);
  }, []);
  const onlyAdmin = session?.roles.length === 1 && session.roles[0] === "administrator";
  const works = online && !!session?.roles.length && !onlyAdmin;
  const mayCommand = !!session?.scope.length && session.roles.some((r) => COMMAND_ROLES.includes(r));
  const command = mayCommand && !incident && hash === "#/command";
  const live = useLive(works);
  const list = useIncidents(works, incident || rulesPage || command ? 10_000 : EVERY_MS, live);
  const [said, setSaid] = useState("");
  const [mark, setMark] = useState(""); // of the open incident, for the title of a page in the background; no number in it
  // emptied first: the same words twice are otherwise no change, and a screen reader stays silent
  // messages of the same moment are read together: none may push another out
  const waiting = useRef<string[]>([]);
  const say = useCallback((text: string) => {
    setSaid("");
    if (waiting.current.push(text) > 1) return;
    setTimeout(() => setSaid(waiting.current.splice(0).join(" ")), 150);
  }, []);
  const category = useCategoryLabel();
  const { fresh, urgent, seen } = list;
  const brief = (i: Incident) => [t(`band.${colourOf(i)}`), category(i.data.category), i.data.place?.text].filter(Boolean).join(", ");
  const urgentText = (some: Incident[]) => t("incidents.urgent", { what: some.slice(0, 2).map(brief).join("; ") }) + (some.length > 2 ? ` ${t("incidents.more", { n: some.length - 2 })}` : "");
  const [show, setShow] = useState<Show>("ALL");
  const news = urgent.filter((i) => i.incidentId !== incident);
  const newsText = news.length ? urgentText(news) : "";
  const newsKey = news.map((i) => `${i.incidentId}:${rankOf(i)}`).join();
  const announced = useRef(new Map<string, number>());
  useEffect(() => {
    const added = news.filter((i) => rankOf(i) > (announced.current.get(i.incidentId) ?? 0));
    announced.current = new Map(news.map((i) => [i.incidentId, rankOf(i)]));
    if (added.length) say(urgentText(added));
  }, [newsKey]);
  useEffect(() => {
    if (incident) seen(incident);
  }, [incident, fresh, seen]);
  useEffect(() => {
    document.title = `${mark}${news.length ? `(${news.length}) ` : ""}RAISE-112`;
  }, [news.length, mark]);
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
          {mayCommand && <a className="r-btn" href="#/command" aria-current={command ? "page" : undefined}>{t("command.title")}</a>}
          {session?.roles.includes("administrator") && !onlyAdmin && <a className="r-btn" href="#/rules">{t("settings.title")}</a>}
          <a className="r-btn" href="/">{t("app.all_apps")}</a>
          <button type="button" className="r-btn" onClick={() => void signOut()}>{t("app.sign_out")}</button>
        </nav>
      </header>
      <p className="r-demo">{t("app.demo_banner")}</p>
      {!online && <p className="r-warning" role="status">{t("app.offline")}</p>}
      <p className="r-sr" role="status">{said}</p>
      {newsText && <p className="r-warning r-actions r-news"><span>{newsText}</span> <a className="r-btn" href="#/" onClick={() => { setShow("ALL"); window.scrollTo(0, 0); }}>{t("incidents.show_urgent")}</a></p>}
      {list.lost && (incident || rulesPage || command) && <p className="r-warning" role="alert">{t("app.lost_news")}</p>}
      <main ref={main} tabIndex={-1}>
        {error ? <Problem k={error} onRetry={load} />
          : !session ? <p role="status">{t("app.loading")}</p>
          : session.roles.length === 0 ? <Problem k="app.no_role" />
          : onlyAdmin || (rulesPage && session.roles.includes("administrator")) ? <><ScoreRules online={online} /><Retention online={online} /></>
          : incident ? <IncidentPage key={incident} id={incident} online={online} live={live} say={say} onTitle={setMark} onSeen={list.known} />
          : command ? <CommandCentre scope={session.scope} online={online} live={live} say={say} />
          : <IncidentList online={online} list={list} show={show} onShow={setShow} />}
      </main>
    </>
  );
}
