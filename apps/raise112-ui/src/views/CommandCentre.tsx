// The command centre (FR-COMMAND, FR-HOTSPOT): incidents, units and cameras of the officer's own area, and places where crime rises.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BANDS, errorKey, fetchAreaNames, fetchChanges, fetchCommandMap, fetchHotspots, fetchRoads, type Band, type CommandMap, type Hotspot, type Hotspots, type Level, type MapFilter, type RoadLines } from "../api";
import { when } from "../i18n";
import { placeText, useCategoryLabel } from "../IncidentDetail";
import type { Live } from "../live";
import { Chip } from "../Score";
import { CATEGORIES } from "../Understanding";
import { useWatch } from "../watch";
import { AreaMap, placed, viewOf, zoomed, type Layers, type MapView } from "./AreaMap";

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

export function CommandCentre({ scope, online, live, say }: { scope: string[]; online: boolean; live: Live; say: (text: string) => void }) {
  const { t, i18n } = useTranslation();
  const category = useCategoryLabel();
  const [filter, setFilter] = useState<MapFilter>({ hours: 24 });
  const [map, setMap] = useState<CommandMap | null>(null);
  const [spots, setSpots] = useState<Hotspots | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [spotsError, setSpotsError] = useState<string | null>(null);
  const [roads, setRoads] = useState<RoadLines | null>(null);
  const [names, setNames] = useState<Map<string, { en: string; te: string }>>(new Map());
  const [view, setView] = useState<MapView | null>(null);
  const [layers, setLayers] = useState<Layers>({ units: true, cameras: false, hotspots: true });
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const mark = useRef("");
  const [mapAt, spotsAt] = [useRef(0), useRef(0)];
  const [mapTurn, spotsTurn] = [useRef(0), useRef(0)];
  const figure = useRef<HTMLElement>(null);

  const readMap = useCallback(async (f: MapFilter, known?: string) => {
    const mine = ++mapTurn.current;
    const m = known ?? (await fetchChanges());
    const found = await fetchCommandMap(f);
    if (mine !== mapTurn.current) return;
    mark.current = m;
    mapAt.current = Date.now();
    setMap(found);
    setError(null);
    return found;
  }, []);
  const readSpots = useCallback(async (area?: string) => {
    const mine = ++spotsTurn.current;
    try {
      const found = await fetchHotspots(area);
      if (mine !== spotsTurn.current) return;
      const whole = found.sources.every((s) => s.status === "ok" || s.status === "TOO_SHORT");
      spotsAt.current = Date.now() - (whole ? 0 : SPOTS_AGAIN_MS - AGAIN_MS);
      setSpots(found);
      setSpotsError(null);
    } catch (e) {
      if (mine !== spotsTurn.current) return;
      spotsAt.current = Date.now() - SPOTS_AGAIN_MS + AGAIN_MS;
      setSpots(null);
      setSpotsError(errorKey(e));
    }
  }, []);
  // another question: the old answer must not stand under the new filter
  const ask = useCallback(async (f: MapFilter) => {
    setBusy(true);
    setChosen([]);
    const turn = mapTurn.current + 1;
    try {
      const found = await readMap(f);
      if (!found) return;
      setView(viewOf(found.incidents.flatMap((i) => placed(i) ?? [])));
      say(t("command.count", { n: found.incidents.length }));
    } catch (e) {
      if (turn !== mapTurn.current) return;
      setMap(null);
      setError(errorKey(e));
    } finally {
      if (turn === mapTurn.current) setBusy(false);
    }
  }, [readMap, say, t]);
  const latest = useRef(ask);
  latest.current = ask;
  const key = JSON.stringify(filter);
  useEffect(() => { if (online) void latest.current(filter); }, [key, online]);
  useEffect(() => { if (online) { setSpots(null); void readSpots(filter.area); } }, [filter.area, online, readSpots]);
  useEffect(() => {
    if (!online) return;
    if (!roads) fetchRoads().then((r) => setRoads(r.box ? r : null), () => undefined); // the marks and the lists serve without roads
    if (!names.size) fetchAreaNames(scope).then(setNames, () => undefined); // then the codes stand for the names
  }, [online]);
  const lost = useWatch({ on: online && !!map && !busy, everyMs: 5000, gapMs: 5000, live }, async () => {
    if (Date.now() - spotsAt.current >= SPOTS_AGAIN_MS) void readSpots(filter.area);
    const m = await fetchChanges();
    if (m !== mark.current || Date.now() - mapAt.current >= AGAIN_MS) await readMap(filter, m);
  });

  const areaName = (path: string) => { const n = names.get(path); return n ? (i18n.language === "te" ? n.te : n.en) : path.split(".").at(-1)!.toUpperCase(); };
  const choices = useMemo(() => areaChoices([...(map?.areas ?? []), ...(filter.area ? [filter.area] : [])], scope), [map?.areas, filter.area, scope]);
  const set = (part: Partial<MapFilter>) => setFilter((f) => ({ ...f, ...part }));
  const bands = filter.bands ?? [...BANDS];
  const flip = (b: Band) => {
    const next = BANDS.filter((x) => (x === b ? !bands.includes(b) : bands.includes(x)));
    if (next.length) set({ bands: next.length === BANDS.length ? undefined : next });
  };
  const go = (p: { latitude: number; longitude: number }, r: number, ids: string[]) => {
    setView({ latitude: p.latitude, longitude: p.longitude, r });
    setChosen(ids);
    figure.current?.scrollIntoView?.({ block: "nearest" });
    figure.current?.focus({ preventScroll: true });
  };
  const seen = view ?? CITY;
  const rows = map?.incidents ?? [];
  const picked = rows.filter((i) => chosen.includes(i.incidentId));
  const bare = rows.filter((i) => !placed(i)).length;

  const row = (i: CommandMap["incidents"][number], from: "map" | "list") => {
    const p = placed(i);
    const what = category(i.category);
    return (
      <li key={i.incidentId} className="r-card">
        <span className="r-actions">{i.band && <Chip band={i.band} />}<strong>{what}</strong></span>
        <span>{placeText(i.place, (metres) => t("field.accuracy", { metres })) ?? t("field.not_known")}</span>
        <span className="r-muted">{when(i.receivedAt)} · {areaName(i.areaPath)}</span>
        <span className={i.state === "NO_UNIT" && (i.band === "RED" || i.band === "ORANGE") ? "r-tag" : "r-muted"}>{i.state === "CLOSED" ? t("command.closed") : i.unit ? t("command.unit", { unit: i.unit }) : i.state === "UNIT" ? t("command.unit_some") : t("head.no_unit")}</span>
        {map!.readings.filter((x) => x.incidentId === i.incidentId).map((x) => <span key={x.registration} className="r-tag">{t("watch.seen", { registration: x.registration, time: when(x.seenAt) })}</span>)}
        <span className="r-actions">
          <a className="r-btn" href={`#/incident/${i.incidentId}`} aria-label={`${t("command.open")}: ${what}, ${when(i.receivedAt)}`}>{t("command.open")}</a>
          {from === "list" && p && <button type="button" className="r-btn" aria-label={`${t("command.show")}: ${what}, ${when(i.receivedAt)}`} onClick={() => go(p, 1500, [i.incidentId])}>{t("command.show")}</button>}
        </span>
      </li>
    );
  };
  return (
    <>
      <div className="r-bar">
        <h1>{t("command.title")}</h1>
        <button type="button" className="r-btn" disabled={busy || !online} onClick={() => { void ask(filter); void readSpots(filter.area); }}>{t("incidents.refresh")}</button>
      </div>
      <p className="r-muted">{t("command.logged")}</p>
      <section className="r-card" aria-label={t("command.filters")}>
        <div className="r-filter">
          <div className="r-form"><label htmlFor="c-area">{t("command.area")}</label>
            <select id="c-area" value={filter.area ?? ""} disabled={!online} onChange={(e) => set({ area: e.target.value || undefined })}>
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
          {BANDS.map((b) => <button key={b} type="button" className="r-btn" aria-pressed={bands.includes(b)} disabled={!online || (bands.length === 1 && bands[0] === b)} onClick={() => flip(b)}>{t(`band.${b}`)}{map && bands.includes(b) ? ` ${rows.filter((i) => i.band === b).length}` : ""}</button>)}
        </div>
      </section>
      {lost && map && <p className="r-warning" role="alert">{t("app.lost")} {t("app.last_right", { time: when(map.at) })}</p>}
      {error && <div className="r-card" role="alert"><p>{t(error)}</p><button type="button" className="r-btn" onClick={() => void ask(filter)}>{t("app.retry")}</button></div>}
      {!map && !error && <p role="status">{t("app.loading")}</p>}
      {map && (
        <section className="r-card r-command" aria-busy={busy}>
          <h2>{t("command.map")}</h2>
          <p className="r-muted">{t("command.count", { n: rows.length })}. {t("incidents.updated", { time: when(map.at) })}.</p>
          {map.more && <p className="r-warning">{t("command.more", { n: rows.length })}</p>}
          {bare > 0 && <p className="r-muted">{t("command.bare", { n: bare })}</p>}
          <figure ref={figure} tabIndex={-1} className="r-mapbox">
            <AreaMap map={map} hotspots={spots?.hotspots ?? []} roads={roads} view={seen} layers={layers} chosen={chosen} onView={setView} onPick={setChosen} />
            <figcaption className="r-muted">{t("command.how")} {roads?.asOf ? t("command.roads", { time: when(roads.asOf) }) : t("command.no_roads")}</figcaption>
          </figure>
          <div className="r-actions">
            <button type="button" className="r-btn" onClick={() => setView(zoomed(seen, 0.5))}>{t("command.closer")}</button>
            <button type="button" className="r-btn" onClick={() => setView(zoomed(seen, 2))}>{t("command.farther")}</button>
            <button type="button" className="r-btn" onClick={() => setView(viewOf(rows.flatMap((i) => placed(i) ?? [])))}>{t("command.whole")}</button>
            {(["units", "cameras", "hotspots"] as const).map((l) => <button key={l} type="button" className="r-btn" aria-pressed={layers[l]} onClick={() => setLayers((x) => ({ ...x, [l]: !x[l] }))}>{t(`command.layer.${l}`)}</button>)}
          </div>
          <div role="status">{picked.length > 0 && <ul className="r-list" aria-label={t("command.here")}>{picked.map((i) => row(i, "map"))}</ul>}</div>
          <Around map={map} />
          <details className="r-fold"><summary>{t("command.key")}</summary><ul>{["call", "rough", "unit", "camera", "reading", "hotspot"].map((k) => <li key={k}>{t(`command.key.${k}`)}</li>)}</ul></details>
          <p className="r-muted">{t("command.no_drones")}</p>
        </section>
      )}
      <Spots found={spots} error={spotsError} areaName={filter.area ? areaName(filter.area) : t("command.all_mine")} onRetry={() => void readSpots(filter.area)} onShow={map ? (h) => go(h, 1500, []) : undefined} />
      {map && (
        <section className="r-card">
          <h2>{t("command.list")}</h2>
          {rows.length === 0 && <p>{t("command.none")}</p>}
          {rows.length > LISTED && <p className="r-muted">{t("command.listed", { n: LISTED, of: rows.length })}</p>}
          <ul className="r-list">{rows.slice(0, LISTED).map((i) => row(i, "list"))}</ul>
        </section>
      )}
    </>
  );
}

function Around({ map }: { map: CommandMap }) {
  const { t } = useTranslation();
  const a = map.around;
  if (a === null) return null;
  if (a === "FAR") return <p className="r-warning">{t("command.far")}</p>;
  const free = a.units.list.filter((u) => u.free).length;
  return (
    <ul className="r-lines">
      <li>{a.units.status === "ok" ? t("command.units", { n: a.units.list.length, free }) : <span className="r-warning">{t("command.unknown", { what: t("source.units") })}</span>}
        {a.units.outOfDate > 0 && <span className="r-muted">{t("nearby.units_old", { n: a.units.outOfDate })}</span>}</li>
      <li>{a.cameras.status === "ok" ? t("command.cameras", { n: a.cameras.total, working: a.cameras.working }) : <span className="r-warning">{t("command.unknown", { what: t("source.cameras") })}</span>}
        {a.cameras.total > a.cameras.list.length && <span className="r-muted">{t("command.cameras_drawn", { n: a.cameras.list.length })}</span>}</li>
      {a.units.rejected + a.cameras.rejected > 0 && <li className="r-warning">{t("command.unreadable", { n: a.units.rejected + a.cameras.rejected })}</li>}
    </ul>
  );
}

function Spots({ found, error, areaName, onRetry, onShow }: { found: Hotspots | null; error: string | null; areaName: string; onRetry: () => void; onShow?: (h: Hotspot) => void }) {
  const { t, i18n } = useTranslation();
  const category = useCategoryLabel();
  const mo = (m: string) => (i18n.exists(`mo.${m}`) ? t(`mo.${m}`) : m);
  const change = (l: Level) => (l.percent === null ? t("hot.few", { n: l.recent, earlier: l.earlier }) : t("hot.level", { n: l.recent, usual: l.usual, change: `${l.percent > 0 ? "+" : ""}${l.percent}` }));
  const silent = found?.sources.filter((s) => s.status !== "ok") ?? [];
  return (
    <section className="r-card">
      <h2>{t("hot.title")}</h2>
      <p className="r-muted">{t("hot.what", { area: areaName })}</p>
      {error && <div role="alert"><p>{t(error)}</p><button type="button" className="r-btn" onClick={onRetry}>{t("app.retry")}</button></div>}
      {!found && !error && <p role="status">{t("app.loading")}</p>}
      {silent.map((s) => <p key={s.source} className="r-warning">{t(s.status === "TOO_SHORT" ? "hot.too_short" : "hot.silent", { source: t(`source.${s.source}`) })}</p>)}
      {found && found.hotspots.length === 0 && <p>{t(silent.length === found.sources.length ? "hot.unknown" : silent.length ? "hot.none_part" : "hot.none")}</p>}
      {!!found?.hotspots.length && (
        <ol className="r-list">
          {found.hotspots.map((h, n) => {
            const where = h.roads.join(" × ") || t("hot.no_road");
            return (
              <li key={`${h.latitude},${h.longitude}`} className="r-card">
                <h3>{t("command.spot", { n: n + 1 })}: {where}</h3>
                <p><strong>{t(`hot.${h.strength}`)}</strong></p>
                <dl className="r-facts">
                  <div><dt>{t("source.calls112")}</dt><dd>{h.calls ? change(h.calls) : t("field.not_known")}</dd></div>
                  <div><dt>{t("hot.firs")}</dt><dd>{h.firs ? change(h.firs) : t("field.not_known")}</dd></div>
                </dl>
                <p>{t("hot.of")}: {h.categories.map((c) => `${category(c.category)} (${[c.calls && t("hot.n_calls", { n: c.calls }), c.firs && t("hot.n_firs", { n: c.firs })].filter(Boolean).join(", ")})`).join("; ")}</p>
                <p>{t("hot.rose")}:</p>
                <ul>{h.signals.slice(0, 4).map((s) => <li key={s.source + s.kind + (s.mo ?? "")}>{t(s.source === "calls" ? "source.calls112" : "hot.firs")}, {t(`hot.kind.${s.kind}`, { mo: s.mo ? mo(s.mo) : "" })}: {change(s)}</li>)}</ul>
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
