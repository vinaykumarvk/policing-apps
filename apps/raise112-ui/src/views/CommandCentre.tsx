// The command centre (FR-COMMAND, FR-HOTSPOT): incidents, units and cameras of the officer's own area, and places where crime rises.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError, BANDS, errorKey, fetchAreaNames, fetchChanges, fetchCommandMap, fetchHotspots, fetchRoads, type Band, type CommandMap, type Hotspot, type Hotspots, type Level, type MapFilter, type RoadLines } from "../api";
import { when } from "../i18n";
import { placeText, useCategoryLabel, useWords } from "../IncidentDetail";
import type { Live } from "../live";
import { Chip } from "../Score";
import { CATEGORIES } from "../Understanding";
import { useWatch } from "../watch";
import { useSteadyRows } from "../still";
import { AreaMap, metresApart, placed, readingKey, spotKey, viewOf, zoomed, type Layers, type MapView, type Pick } from "./AreaMap";

const HOURS = [1, 6, 24, 72, 168, 720] as const;
const LISTED = 50;
/** units move though no incident changes */
const AGAIN_MS = 30_000;
const SPOTS_AGAIN_MS = 5 * 60_000;
const CITY: MapView = { latitude: 17.44, longitude: 78.45, r: 9000 };

/** Every unit of the police between the officer's posting and the stations that have incidents, each under the one above it. */
export function areaChoices(areas: string[], scope: string[]): { path: string; depth: number }[] {
  const all = new Set<string>();
  for (const a of areas) {
    const root = scope.filter((s) => a === s || a.startsWith(`${s}.`)).sort((x, y) => x.length - y.length)[0];
    if (root === undefined) continue;
    for (let p = a; p.length >= root.length; p = p.slice(0, Math.max(0, p.lastIndexOf(".")))) all.add(p);
  }
  const least = Math.min(...[...all].map((p) => p.split(".").length));
  // "/" sorts before every letter, so that a unit's own parts follow it directly
  return [...all].sort((a, b) => (a.replaceAll(".", "/") < b.replaceAll(".", "/") ? -1 : 1)).map((path) => ({ path, depth: path.split(".").length - least }));
}

/** Many taps on the filters in a row are one question. */
const SETTLE_MS = 300;
const PICKED = 10;
const keyOf = (f: MapFilter) => JSON.stringify([f.hours, f.area, f.category, f.bands]);

export function CommandCentre({ scope, online, live, say }: { scope: string[]; online: boolean; live: Live; say: (text: string) => void }) {
  const { t, i18n } = useTranslation();
  const category = useCategoryLabel();
  const words = useWords();
  const [filter, setFilter] = useState<MapFilter>({ hours: 24 });
  // each answer is kept with its question: under another filter it is not shown
  const [got, setGot] = useState<{ key: string; map: CommandMap } | null>(null);
  const [gotSpots, setGotSpots] = useState<{ area: string; found: Hotspots } | null>(null);
  const [areas, setAreas] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [spotsError, setSpotsError] = useState<string | null>(null);
  const [roads, setRoads] = useState<RoadLines | null | undefined>(undefined); // null: could not be loaded
  const [names, setNames] = useState<Map<string, { en: string; te: string }>>(new Map());
  const [view, setView] = useState<MapView | null>(null);
  const [layers, setLayers] = useState<Layers>({ units: true, cameras: false, hotspots: true });
  const [chosen, setChosen] = useState<Pick[]>([]);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  const [ignored, setIgnored] = useState(0);
  useEffect(() => {
    if (!ignored) return;
    const timer = setTimeout(() => setIgnored(0), 4000);
    return () => clearTimeout(timer);
  }, [ignored]);
  const [listed, setListed] = useState(LISTED);
  const [allPicked, setAllPicked] = useState(false);
  const key = keyOf(filter);
  const area = filter.area ?? "";
  const map = got?.key === key ? got.map : null;
  const spots = gotSpots?.area === area ? gotSpots.found : null;
  const now = useRef({ filter, key, area });
  now.current = { filter, key, area };
  const asking = useRef(false); // what the officer asked for is under way: nothing automatic may come between
  const turn = useRef(0);
  const mark = useRef("");
  const [mapAt, spotsAt, extrasAt] = [useRef(0), useRef(0), useRef(0)];
  const spotsFor = useRef<string | null>(null); // the area whose hotspots are being asked for
  const viewFor = useRef("");
  const figure = useRef<HTMLElement>(null);
  const box = useRef<HTMLUListElement>(null);
  const missed = useSteadyRows(box);

  /** What an officer may no longer see goes from the screen, and nothing asks again by itself: each refusal is on record. */
  const refusedBy = (e: unknown): boolean => {
    if (!(e instanceof ApiError) || e.status !== 403) return false;
    turn.current++; // nor may an answer that is still on its way be shown
    [asking.current, spotsFor.current, spotsAt.current] = [false, null, 0];
    setBusy(false);
    setRefused(true);
    setError(errorKey(e));
    setSpotsError(errorKey(e));
    setGot(null);
    setGotSpots(null);
    setChosen([]);
    return true;
  };
  /** The officer has moved the map: from now on it stays there. Where there was nothing to show, the next incident is. */
  const turnTo = (v: MapView | null) => { viewFor.current = v ? key : ""; setView(v); };
  /** Only the last question asked may answer. True when this was it. */
  const read = async (known?: string): Promise<CommandMap | null> => {
    const [mine, q] = [++turn.current, now.current];
    try {
      const m = known ?? (await fetchChanges());
      const found = await fetchCommandMap(q.filter);
      if (mine !== turn.current) return null;
      mark.current = m;
      mapAt.current = Date.now();
      setGot({ key: q.key, map: found });
      setAreas(found.areas);
      setError(null);
      if (viewFor.current !== q.key) { // for a new filter, or once the first incident with a place is there; never else
        const v = viewOf(found.incidents.flatMap((i) => placed(i) ?? []));
        if (v) {
          setView(v);
          viewFor.current = q.key;
        }
      }
      return found;
    } catch (e) {
      if (mine !== turn.current) return null;
      setError(errorKey(e));
      refusedBy(e);
      throw e;
    }
  };
  /** The officer's own question. What stands on the page for the same filter stays when it fails. */
  const ask = async () => {
    asking.current = true;
    setBusy(true);
    setRefused(false);
    const mine = turn.current + 1;
    const found = await read().catch(() => null);
    if (mine !== turn.current) return; // a later one is under way and will say so itself
    asking.current = false;
    setBusy(false);
    if (found) say(t("command.count", { n: found.incidents.length }));
  };
  const readSpots = async () => {
    const mine = now.current.area;
    if (spotsFor.current === mine) return; // a slow answer is waited for, not asked for again
    spotsFor.current = mine;
    let wait = AGAIN_MS;
    try {
      const found = await fetchHotspots(mine || undefined);
      if (spotsFor.current !== mine) return;
      if (found.sources.every((x) => ["ok", "TOO_SHORT", "TOO_MANY"].includes(x.status))) wait = SPOTS_AGAIN_MS;
      setGotSpots({ area: mine, found });
      setSpotsError(null);
    } catch (e) {
      if (spotsFor.current !== mine || refusedBy(e)) return;
      setSpotsError(errorKey(e));
    }
    spotsFor.current = null;
    spotsAt.current = Date.now() + wait;
  };
  /** What the map can do without, for a while. */
  const readExtras = () => {
    extrasAt.current = Date.now() + AGAIN_MS;
    if (!roads) fetchRoads().then((r) => setRoads(r.box ? r : null), () => setRoads(null));
    if (!names.size) fetchAreaNames(scope).then(setNames, () => undefined); // until then the codes stand for the names
  };
  const latest = useRef({ ask, readSpots });
  latest.current = { ask, readSpots };
  const begun = useRef(false);
  useEffect(() => {
    setView(null);
    viewFor.current = "";
    setChosen([]);
    setListed(LISTED);
    setError(null);
    if (!online) return;
    turn.current++; // an answer under way is for another filter
    asking.current = true;
    setBusy(true);
    const timer = setTimeout(() => void latest.current.ask(), begun.current ? SETTLE_MS : 0);
    begun.current = true;
    return () => clearTimeout(timer);
  }, [key]);
  useEffect(() => { setSpotsError(null); if (online) void latest.current.readSpots(); }, [area]);
  useEffect(() => { if (!online) { asking.current = false; setBusy(false); } }, [online]);
  const lost = useWatch({ on: online && !refused, everyMs: 5000, gapMs: 10_000, live }, async () => {
    if (Date.now() >= extrasAt.current && (!roads || !names.size)) readExtras();
    if (Date.now() >= spotsAt.current) void readSpots();
    if (asking.current) return;
    const before = turn.current;
    const m = await fetchChanges().catch((e) => { refusedBy(e); throw e; });
    if (before !== turn.current) return; // the officer has asked for something meanwhile
    if (!map || error || m !== mark.current || Date.now() - mapAt.current >= AGAIN_MS) await read(m);
  });

  const areaName = (path: string) => { const n = names.get(path); return n ? (i18n.language === "te" ? n.te : n.en) : path.split(".").at(-1)!.toUpperCase(); };
  const choices = useMemo(() => areaChoices([...areas, ...(filter.area ? [filter.area] : [])], scope), [areas, filter.area, scope]);
  const set = (part: Partial<MapFilter>) => setFilter((f) => ({ ...f, ...part }));
  const bands = filter.bands ?? [...BANDS];
  const flip = (b: Band) => {
    const next = BANDS.filter((x) => (x === b ? !bands.includes(b) : bands.includes(x)));
    if (next.length) set({ bands: next.length === BANDS.length ? undefined : next });
  };
  const pick = (marks: Pick[]) => { setChosen(marks); setAllPicked(false); };
  const go = (p: { latitude: number; longitude: number }, marks: Pick[]) => {
    turnTo({ latitude: p.latitude, longitude: p.longitude, r: 1500 });
    pick(marks);
    figure.current?.scrollIntoView?.({ block: "nearest" });
    figure.current?.focus({ preventScroll: true });
  };
  const seen = view ?? CITY;
  const rows = map?.incidents ?? [];
  const bare = rows.filter((i) => !placed(i)).length;
  const type = (u: { callSign: string; type: string }) => t("command.unit_name", { unit: u.callSign, type: words(u.type) });

  const row = (i: CommandMap["incidents"][number], from: "map" | "list") => {
    const p = placed(i);
    const what = category(i.category);
    return (
      <li key={i.incidentId} data-id={i.incidentId} className="r-card">
        <span className="r-actions">{i.band ? <Chip band={i.band} /> : <span className="r-muted">{t("command.unscored_one")}</span>}<strong>{what}</strong></span>
        <span>{placeText(i.place, (metres) => t("field.accuracy", { metres })) ?? t("field.not_known")}</span>
        <span className="r-muted">{when(i.receivedAt)} · {areaName(i.areaPath)}</span>
        <span className={i.state === "NO_UNIT" && (i.band === "RED" || i.band === "ORANGE") ? "r-tag" : "r-muted"}>{i.state === "CLOSED" ? t("command.closed") : i.unit ? t("command.unit", { unit: i.unit }) : i.state === "UNIT" ? t("command.unit_some") : t("head.no_unit")}</span>
        {map!.readings.filter((x) => x.incidentId === i.incidentId).map((x) => <span key={x.registration} className="r-tag">{t("watch.seen", { registration: x.registration, time: when(x.seenAt) })}</span>)}
        <span className="r-actions">
          <a className="r-btn" href={`#/incident/${i.incidentId}`} aria-label={`${t("command.open")}: ${what}, ${when(i.receivedAt)}`}>{t("command.open")}</a>
          {from === "list" && p && <button type="button" className="r-btn" aria-label={`${t("command.show")}: ${what}, ${when(i.receivedAt)}`} onClick={() => go(p, [`incident:${i.incidentId}`])}>{t("command.show")}</button>}
        </span>
      </li>
    );
  };
  /** What a chosen mark is; null when a refresh has taken it away. */
  const told = (k: Pick) => {
    const [kind, id] = [k.slice(0, k.indexOf(":")), k.slice(k.indexOf(":") + 1)];
    if (kind === "incident") { const i = rows.find((x) => x.incidentId === id); return i ? row(i, "map") : null; }
    const u = kind === "unit" && map?.around?.units.list.find((x) => x.id === id);
    const c = kind === "camera" && map?.around?.cameras.list.find((x) => x.id === id);
    const x = kind === "reading" && map?.readings.find((y) => readingKey(y) === k);
    const at = kind === "spot" ? spots?.hotspots.findIndex((y) => spotKey(y) === k) ?? -1 : -1;
    const h = at >= 0 && spots!.hotspots[at];
    const text = u ? `${type(u)} · ${t(u.free ? "patrol.free" : "patrol.busy")} · ${t("patrol.position", { time: when(u.recordTime) })}`
      : c ? [t("command.camera", { name: c.name }), t(c.working ? "command.camera_on" : "command.camera_off"), c.anpr && t("command.camera_anpr")].filter(Boolean).join(" · ")
      : x ? t("watch.seen", { registration: x.registration, time: when(x.seenAt) })
      : h ? `${t("command.spot", { n: at + 1 })}: ${h.roads.join(" × ") || t("hot.no_road")}` : null;
    return text && <li key={k} className="r-card">{text}</li>;
  };
  const picked = chosen.flatMap((k) => told(k) ?? []);
  return (
    <>
      <div className="r-bar">
        <h1>{t("command.title")}</h1>
        {/* not `disabled` while it works: that would take the focus away */}
        <button type="button" className="r-btn" disabled={!online} aria-disabled={busy} onClick={() => { if (busy) return; void ask(); void readSpots(); }}>{t("incidents.refresh")}</button>
      </div>
      <p className="r-muted">{t("command.logged")}</p>
      <section className="r-card" aria-label={t("command.filters")}>
        <div className="r-filter">
          <div className="r-form"><label htmlFor="c-area">{t("command.area")}</label>
            <select id="c-area" value={area} disabled={!online} onChange={(e) => set({ area: e.target.value || undefined })}>
              <option value="">{t("command.all_mine")}</option>
              {choices.map((c) => <option key={c.path} value={c.path}>{"\u2003".repeat(c.depth) + areaName(c.path)}</option>)}
            </select></div>
          <div className="r-form"><label htmlFor="c-kind">{t("command.kind")}</label>
            <select id="c-kind" value={filter.category ?? ""} disabled={!online} onChange={(e) => set({ category: e.target.value || undefined })}>
              <option value="">{t("command.all_kinds")}</option>
              {CATEGORIES.map((c) => <option key={c} value={c}>{category(c)}</option>)}
            </select></div>
          <div className="r-form"><label htmlFor="c-hours">{t("command.period")}</label>
            <select id="c-hours" value={filter.hours} disabled={!online} onChange={(e) => set({ hours: Number(e.target.value) })}>
              {HOURS.map((h) => <option key={h} value={h}>{h < 72 ? t(h === 1 ? "command.hour" : "command.hours", { n: h }) : t("command.days", { n: h / 24 })}</option>)}
            </select></div>
        </div>
        <div className="r-actions" role="group" aria-label={t("command.colours")}>
          {BANDS.map((b) => <button key={b} type="button" className="r-btn" aria-pressed={bands.includes(b)} disabled={!online || (bands.length === 1 && bands[0] === b)} onClick={() => flip(b)}>{t(`band.${b}`)}{map ? ` ${map.counts[b]}` : ""}</button>)}
        </div>
        {!!map?.counts.NONE && <p>{t("command.unscored", { n: map.counts.NONE })}</p>}
        {!!map?.withoutKind && <p>{t("command.without_kind", { n: map.withoutKind })}</p>}
      </section>
      {(lost || error) && map && <p className="r-warning" role="alert">{error && error !== "error.network" ? `${t(error)} ` : ""}{t("app.lost")} {t("app.last_right", { time: when(map.at) })}</p>}
      {error && !map && <div className="r-card" role="alert"><p>{t(error)}</p><button type="button" className="r-btn" disabled={!online} aria-disabled={busy} onClick={() => { if (!busy) void ask(); }}>{t("app.retry")}</button></div>}
      {!map && !error && <p role="status">{t(online ? "app.loading" : "command.offline")}</p>}
      {map && (
        <section className="r-card r-command" aria-busy={busy}>
          <h2>{t("command.map")}</h2>
          <p className="r-muted">{t("command.count", { n: rows.length })}. {t("incidents.updated", { time: when(map.at) })}.</p>
          {map.more && <p className="r-warning">{t("command.more", { n: rows.length })}</p>}
          {bare > 0 && <p className="r-muted">{t("command.bare", { n: bare })}</p>}
          <figure ref={figure} tabIndex={-1} className="r-mapbox">
            <AreaMap map={map} hotspots={spots?.hotspots ?? NONE} roads={roads ?? null} view={seen} layers={layers} chosen={chosen} onView={turnTo} onPick={pick} />
            <figcaption className="r-muted">{t("command.how")} {roads?.asOf ? t("command.roads", { time: when(roads.asOf) }) : roads === null ? t("command.no_roads") : ""}</figcaption>
          </figure>
          <div className="r-actions">
            <button type="button" className="r-btn" onClick={() => turnTo(zoomed(seen, 0.5))}>{t("command.closer")}</button>
            <button type="button" className="r-btn" onClick={() => turnTo(zoomed(seen, 2))}>{t("command.farther")}</button>
            <button type="button" className="r-btn" onClick={() => turnTo(viewOf(rows.flatMap((i) => placed(i) ?? [])))}>{t("command.whole")}</button>
            {(["units", "cameras", "hotspots"] as const).map((l) => <button key={l} type="button" className="r-btn" aria-pressed={layers[l]} onClick={() => setLayers((x) => ({ ...x, [l]: !x[l] }))}>{t(`command.layer.${l}`)}</button>)}
          </div>
          <p role="status">{picked.length > 0 && t("command.picked", { n: picked.length })}</p>
          {picked.length > 0 && <ul className="r-list" aria-label={t("command.here")}>{allPicked ? picked : picked.slice(0, PICKED)}</ul>}
          {!allPicked && picked.length > PICKED && <button type="button" className="r-btn r-go" onClick={() => setAllPicked(true)}>{t("command.rest", { n: picked.length - PICKED })}</button>}
          <Around map={map} name={type} />
          <details className="r-fold"><summary>{t("command.key")}</summary><ul>{["call", "rough", "unit", "camera", "reading", "hotspot"].map((k) => <li key={k}>{t(`command.key.${k}`)}</li>)}</ul></details>
          <p className="r-muted">{t("command.no_drones")}</p>
        </section>
      )}
      <Spots found={spots} error={spotsError} online={online} areaName={filter.area ? areaName(filter.area) : t("command.all_mine")} onRetry={() => { if (refused) void ask(); void readSpots(); }} onShow={map ? (h) => go(h, [spotKey(h)]) : undefined} />
      {map && (
        <section className="r-card">
          <h2>{t("command.list")}</h2>
          {rows.length === 0 && <p>{t("command.none")}</p>}
          {rows.length > listed && <p className="r-muted">{t("command.listed", { n: listed, of: rows.length })}</p>}
          <ul ref={box} className="r-list" onClickCapture={(e) => { if (missed(e)) { e.preventDefault(); e.stopPropagation(); setIgnored(Date.now()); say(t("app.tap_ignored")); } }}>{rows.slice(0, listed).map((i) => row(i, "list"))}</ul>
          {rows.length > listed && <button type="button" className="r-btn r-go" onClick={() => setListed(listed + LISTED)}>{t("command.show_more", { n: Math.min(LISTED, rows.length - listed) })}</button>}
        </section>
      )}
      {/* at the bottom edge, so that it is seen wherever the officer is on the page and moves nothing */}
      {ignored > 0 && <div className="r-seen r-seen--line"><p><strong>{t("app.tap_ignored")}</strong></p></div>}
    </>
  );
}
const NONE: Hotspot[] = [];

function Around({ map, name }: { map: CommandMap; name: (u: { callSign: string; type: string }) => string }) {
  const { t } = useTranslation();
  const category = useCategoryLabel();
  const a = map.around;
  if (a === null) return <p className="r-muted">{t(map.incidents.length ? "command.not_asked" : "command.nothing_asked")}</p>;
  const free = a.units.list.filter((u) => u.free).length;
  // where each unit is, for those who do not use the map
  const near = (u: { latitude: number; longitude: number }) => map.incidents.flatMap((i) => { const p = placed(i); return p ? [{ i, m: metresApart(u, p) }] : []; }).sort((x, y) => x.m - y.m)[0];
  return (
    <>
      <ul className="r-lines">
        <li>{a.units.status === "ok" ? t("command.units", { n: a.units.list.length, free }) : <span className="r-warning">{t(a.units.status === "too_big" ? "command.too_dense" : "command.unknown", { what: t("source.units") })}</span>}
          {a.units.outOfDate > 0 && <span className="r-muted">{t("nearby.units_old", { n: a.units.outOfDate })}</span>}</li>
        <li>{a.cameras.status === "ok" ? t("command.cameras", { n: a.cameras.total, working: a.cameras.working }) : <span className="r-warning">{t(a.cameras.status === "too_big" ? "command.too_dense" : "command.unknown", { what: t("source.cameras") })}</span>}
          {a.cameras.total > a.cameras.list.length && <span className="r-muted">{t("command.cameras_drawn", { n: a.cameras.list.length })}</span>}</li>
        {a.units.rejected + a.cameras.rejected > 0 && <li className="r-warning">{t("command.unreadable", { n: a.units.rejected + a.cameras.rejected })}</li>}
        {a.left > 0 && <li className="r-warning">{t("command.left", { n: a.left })}</li>}
      </ul>
      {a.units.list.length > 0 && (
        <details className="r-fold"><summary>{t("command.unit_list")}</summary>
          <ul>{[...a.units.list].sort((x, y) => Number(y.free) - Number(x.free) || (x.callSign < y.callSign ? -1 : 1)).map((u) => {
            const n = near(u);
            return <li key={u.id}>{name(u)} · {t(u.free ? "patrol.free" : "patrol.busy")}{n && ` · ${t("command.unit_near", { km: (n.m / 1000).toFixed(1), what: [category(n.i.category), n.i.place?.text].filter(Boolean).join(", ") })}`}</li>;
          })}</ul>
        </details>
      )}
    </>
  );
}

function Spots({ found, error, online, areaName, onRetry, onShow }: { found: Hotspots | null; error: string | null; online: boolean; areaName: string; onRetry: () => void; onShow?: (h: Hotspot) => void }) {
  const { t, i18n } = useTranslation();
  const category = useCategoryLabel();
  const mo = (m: string) => (i18n.exists(`mo.${m}`) ? t(`mo.${m}`) : m);
  const days = (source: "calls" | "firs") => found?.sources.find((x) => x.source === (source === "calls" ? "calls112" : "cctns"))?.pastDays ?? 0;
  const change = (l: Level, source: "calls" | "firs") => (l.percent === null ? t("hot.few", { n: l.recent, earlier: l.earlier, days: days(source) }) : t("hot.level", { n: l.recent, usual: l.usual, change: `${l.percent > 0 ? "+" : ""}${l.percent}` }));
  const silent = found?.sources.filter((s) => s.status !== "ok") ?? [];
  const unread = found?.sources.reduce((n, s) => n + s.rejected, 0) ?? 0;
  const nothing = found?.sources.every((s) => s.status !== "ok" || (s.rejected > 0 && !s.counted));
  return (
    <section className="r-card">
      <h2>{t("hot.title")}</h2>
      <p className="r-muted">{t("hot.what", { area: areaName })}</p>
      {found && <p className="r-muted">{t("incidents.updated", { time: when(found.at) })}.</p>}
      {unread > 0 && <p className="r-warning">{t("command.unreadable", { n: unread })}</p>}
      {error && <div role="alert"><p>{t(error)}</p><button type="button" className="r-btn" disabled={!online} onClick={onRetry}>{t("app.retry")}</button></div>}
      {!found && !error && <p>{t(online ? "app.loading" : "command.offline")}</p>}
      {silent.map((s) => <p key={s.source} className="r-warning">{t(s.status === "TOO_SHORT" ? "hot.too_short" : s.status === "TOO_MANY" ? "hot.too_many" : "hot.silent", { source: t(`source.${s.source}`) })}</p>)}
      {found && found.hotspots.length === 0 && <p>{t(nothing ? "hot.unknown" : silent.length || unread ? "hot.none_part" : "hot.none")}</p>}
      {!!found?.hotspots.length && (
        <ol className="r-list">
          {found.hotspots.map((h, n) => {
            const where = h.roads.join(" × ") || t("hot.no_road");
            return (
              <li key={`${h.latitude},${h.longitude}`} className="r-card">
                <h3>{t("command.spot", { n: n + 1 })}: {where}</h3>
                <p><strong>{t(`hot.${h.strength}`)}</strong></p>
                <dl className="r-facts">
                  <div><dt>{t("source.calls112")}</dt><dd>{h.calls ? change(h.calls, "calls") : t("field.not_known")}</dd></div>
                  <div><dt>{t("hot.firs")}</dt><dd>{h.firs ? change(h.firs, "firs") : t("field.not_known")}</dd></div>
                </dl>
                <p>{t("hot.of")}: {h.categories.map((c) => `${category(c.category)} (${[c.calls && t("hot.n_calls", { n: c.calls }), c.firs && t("hot.n_firs", { n: c.firs })].filter(Boolean).join(", ")})`).join("; ")}</p>
                <p>{t("hot.rose")}:</p>
                <ul>{h.signals.slice(0, 4).map((s) => <li key={s.source + s.kind + (s.mo ?? "")}>{t(s.source === "calls" ? "source.calls112" : "hot.firs")}, {t(`hot.kind.${s.kind}`, { mo: s.mo ? mo(s.mo) : "" })}: {change(s, s.source)}</li>)}</ul>
                <p>{t("hot.suggest")}: {h.suggest.map((x) => t(`hot.do.${x}`)).join(", ")}</p>
                {onShow && <button type="button" className="r-btn r-go" aria-label={`${t("command.show")}: ${t("command.spot", { n: n + 1 })}`} onClick={() => onShow(h)}>{t("command.show")}</button>}
              </li>
            );
          })}
        </ol>
      )}
      {found && <p className="r-muted">{t("hot.note")}{found.sources.some((s) => s.unplaced > 0) && ` ${t("hot.unplaced", { n: found.sources.reduce((a, s) => a + s.unplaced, 0) })}`}</p>}
    </section>
  );
}
