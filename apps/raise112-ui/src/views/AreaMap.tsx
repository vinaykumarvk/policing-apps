// The command centre's map. It is drawn here from our own road data: no map company learns where incidents are.
// What it shows also stands in the lists below it, so nothing depends on seeing or touching it.
import { memo, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import type { CommandMap, Hotspot, RoadLines } from "../api";

type Place = { latitude: number; longitude: number };
/** middle, and metres from there to the nearer edge */
export interface MapView extends Place { r: number }
export interface Layers { units: boolean; cameras: boolean; hotspots: boolean }
const M = 111_195;
/** the farthest view holds the whole state */
const [NEAREST_M, FARTHEST_M] = [300, 700_000];
/** half of a 44 px target */
const TAP_PX = 22;
const DRAG_PX = 6;
/** a place known less exactly than this is drawn open */
const EXACT_M = 500;

/** a mark that was chosen on the map */
export type Pick = `${"incident" | "unit" | "camera" | "spot" | "reading"}:${string}`;
export const readingKey = (x: { incidentId: string; registration: string }): Pick => `reading:${x.incidentId} ${x.registration}`;
/** by its place: the order changes when another one rises */
export const spotKey = (h: Place): Pick => `spot:${h.latitude},${h.longitude}`;
export const zoomed = (v: MapView, by: number): MapView => ({ ...v, r: Math.min(FARTHEST_M, Math.max(NEAREST_M, v.r * by)) });
/** The smallest view that holds all places; null without any. */
export function viewOf(places: Place[]): MapView | null {
  if (!places.length) return null;
  const mid = (k: keyof Place) => (Math.min(...places.map((p) => p[k])) + Math.max(...places.map((p) => p[k]))) / 2;
  const at = { latitude: mid("latitude"), longitude: mid("longitude") };
  const xy = flat(at);
  return { ...at, r: Math.min(FARTHEST_M, Math.max(1500, ...places.flatMap((p) => xy(p).map(Math.abs))) * 1.15) };
}
/** Metres east and south of a middle. */
const flat = (o: Place) => {
  const k = M * Math.cos((o.latitude * Math.PI) / 180);
  return (p: Place): [number, number] => [(p.longitude - o.longitude) * k, (o.latitude - p.latitude) * M];
};
export const metresApart = (a: Place, b: Place): number => Math.hypot(...flat(a)(b));
export const placed = (i: CommandMap["incidents"][number]): Place | null =>
  i.place?.latitude !== undefined && i.place.longitude !== undefined ? { latitude: i.place.latitude, longitude: i.place.longitude } : null;

const Roads = memo(function Roads({ roads, origin }: { roads: RoadLines; origin: Place }) {
  const paths = useMemo(() => {
    const xy = flat(origin);
    const out = ["", "", "", ""];
    for (const [cls, ...p] of roads.lines) for (let i = 0; i < p.length; i += 2) out[cls] += `${i ? "L" : "M"}${xy({ latitude: p[i] / 1e5, longitude: p[i + 1] / 1e5 }).map(Math.round).join(" ")}`;
    return out;
  }, [roads, origin]);
  return <g>{[3, 2, 1, 0].map((c) => <path key={c} d={paths[c]} className={`r-map__road r-map__road--${c}`} />)}</g>;
});

const middleOf = (roads: RoadLines | null, first: Place): Place => (roads?.box ? { latitude: (roads.box[0] + roads.box[2]) / 2, longitude: (roads.box[1] + roads.box[3]) / 2 } : first);

/** All marks. Moving the map does not draw them again. */
const Marks = memo(function Marks({ map, hotspots, layers, chosen, r, origin }: { map: CommandMap; hotspots: Hotspot[]; layers: Layers; chosen: Pick[]; r: number; origin: Place }) {
  const { t } = useTranslation();
  const xy = flat(origin);
  const s = r / 17;
  const mark = (p: Place) => { const [x, y] = xy(p); return `translate(${x} ${y})`; };
  const ring = (key: Pick) => chosen.includes(key) && <circle r={s * 1.7} className="r-map__chosen" />;
  return (
    <>
      {layers.hotspots && hotspots.map((h, n) => (
        <g key={`${h.latitude},${h.longitude}`} transform={mark(h)} data-mark="hotspot">
          <circle r={h.radiusM} className={`r-map__hot r-map__hot--${h.strength.toLowerCase()}`} />
          <text y={-h.radiusM - s * 0.4} fontSize={s * 1.6} className="r-map__text">{t("command.spot", { n: n + 1 })}</text>
        </g>
      ))}
      {layers.cameras && map.around?.cameras.list.map((c) => (
        <g key={c.id} transform={mark(c)} data-mark="camera">
          {ring(`camera:${c.id}`)}
          <rect x={-s * 0.35} y={-s * 0.35} width={s * 0.7} height={s * 0.7} className={c.working ? "r-map__camera" : "r-map__camera r-map__camera--off"} />
        </g>
      ))}
      {layers.units && map.around?.units.list.map((u) => (
        <g key={u.id} transform={mark(u)} data-mark="unit">
          {ring(`unit:${u.id}`)}
          <path d={`M0 ${-s} L${s * 0.9} ${s * 0.7} L${-s * 0.9} ${s * 0.7}Z`} className={u.free ? "r-map__unit" : "r-map__unit r-map__unit--busy"} />
        </g>
      ))}
      {map.readings.map((x) => (
        <g key={readingKey(x)} transform={mark(x)} data-mark="reading">
          {ring(readingKey(x))}
          <path d={`M0 ${-s} L${s} 0 L0 ${s} L${-s} 0Z`} className="r-map__reading" />
        </g>
      ))}
      {[...map.incidents].reverse().map((i) => { // the most urgent last, so that they lie on top
        const p = placed(i);
        if (!p) return null;
        const rough = i.place?.accuracyM === undefined || i.place.accuracyM > EXACT_M;
        return (
          <g key={i.incidentId} transform={mark(p)} data-mark="incident" className={`r-map__call r-map__call--${(i.band ?? "none").toLowerCase()}${rough ? " r-map__call--rough" : ""}${i.state === "CLOSED" ? " r-map__call--closed" : ""}`}>
            {ring(`incident:${i.incidentId}`)}
            <circle r={s} />
            <text y={s * 0.45} fontSize={s * 1.3}>{i.band ? t(`command.letter.${i.band}`) : "?"}</text>
          </g>
        );
      })}
    </>
  );
});

export function AreaMap({ map, hotspots, roads, view, layers, chosen, onView, onPick }: {
  map: CommandMap; hotspots: Hotspot[]; roads: RoadLines | null; view: MapView; layers: Layers;
  chosen: Pick[]; onView: (v: MapView) => void; onPick: (marks: Pick[]) => void;
}) {
  const { t } = useTranslation();
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ x: number; y: number; from: MapView; to: MapView | null } | null>(null);
  // everything is drawn once around a fixed point; moving the map only moves the window
  const first = useRef<Place>({ latitude: view.latitude, longitude: view.longitude });
  const origin = useMemo(() => middleOf(roads, first.current), [roads]);
  const xy = flat(origin);
  const [cx, cy] = xy(view);
  const { r } = view;
  const back = (x: number, y: number): Place => ({ latitude: origin.latitude - y / M, longitude: origin.longitude + x / (M * Math.cos((origin.latitude * Math.PI) / 180)) });
  const rect = () => svg.current!.getBoundingClientRect();
  const perPx = (b: DOMRect) => (2 * r) / Math.max(1, Math.min(b.width, b.height));
  const windowOf = (v: MapView) => { const [x, y] = xy(v); return `${x - v.r} ${y - v.r} ${2 * v.r} ${2 * v.r}`; };
  // how much wider than high it is, to know what is out of sight
  const [wide, setWide] = useState(1);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined" || !svg.current) return;
    const o = new ResizeObserver(([e]) => { const { width, height } = e.contentRect; if (width && height) setWide(width / height); });
    o.observe(svg.current);
    return () => o.disconnect();
  }, []);
  const out = map.incidents.filter((i) => { const p = placed(i); if (!p) return false; const [x, y] = xy(p); return Math.abs(x - cx) > r * Math.max(1, wide) || Math.abs(y - cy) > r * Math.max(1, 1 / wide); }).length;

  const down = (e: PointerEvent) => { if (e.isPrimary && e.button === 0) drag.current = { x: e.clientX, y: e.clientY, from: view, to: null }; };
  const drop = () => { const d = drag.current; drag.current = null; if (d?.to) onView(d.to); };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || !e.isPrimary) return;
    if (e.pointerType === "mouse" && !(e.buttons & 1)) return drop(); // let go outside the map
    const [dx, dy] = [e.clientX - d.x, e.clientY - d.y];
    if (!d.to && Math.hypot(dx, dy) < DRAG_PX) return;
    if (!d.to) svg.current!.setPointerCapture?.(e.pointerId);
    const [x, y] = xy(d.from);
    const k = perPx(rect());
    d.to = { ...back(x - dx * k, y - dy * k), r };
    svg.current!.setAttribute("viewBox", windowOf(d.to)); // straight to the picture: drawing the page for every step is too slow on a phone
  };
  const cancel = () => { // the finger was scrolling the page
    const d = drag.current;
    drag.current = null;
    if (d?.to) svg.current!.setAttribute("viewBox", windowOf(d.from));
  };
  const up = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || d.to) return drop();
    drag.current = null;
    const b = rect();
    const k = perPx(b);
    const [x, y] = [cx + (e.clientX - b.left - b.width / 2) * k, cy + (e.clientY - b.top - b.height / 2) * k];
    const near = (all: { key: Pick; at: Place | null }[], reach = 0) => all.flatMap(({ key, at }) => {
      if (!at) return [];
      const [a, c] = xy(at);
      const m = Math.hypot(a - x, c - y);
      return m <= Math.max(TAP_PX * k, reach) ? [{ key, m }] : [];
    }).sort((a, c) => a.m - c.m).map((n) => n.key);
    const found = [
      ...near(map.incidents.map((i) => ({ key: `incident:${i.incidentId}`, at: placed(i) }))),
      ...near(map.readings.map((q) => ({ key: readingKey(q), at: q }))),
      ...(layers.units ? near(map.around?.units.list.map((u) => ({ key: `unit:${u.id}`, at: u })) ?? []) : []),
      ...(layers.cameras ? near(map.around?.cameras.list.map((c) => ({ key: `camera:${c.id}`, at: c })) ?? []) : []),
      ...(layers.hotspots ? hotspots.flatMap((h) => near([{ key: spotKey(h), at: h }], h.radiusM)) : []),
    ];
    onPick(found);
    if (!found.length) onView({ ...back(x, y), r }); // the way to move the map without dragging
  };

  return (
    <>
      <svg ref={svg} className="r-map" viewBox={windowOf(view)} role="img" aria-label={t("command.map_label", { n: map.incidents.filter(placed).length })}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel}>
        {roads && <Roads roads={roads} origin={origin} />}
        <Marks map={map} hotspots={hotspots} layers={layers} chosen={chosen} r={r} origin={origin} />
      </svg>
      {out > 0 && <p><strong>{t("command.outside", { n: out })}</strong></p>}
    </>
  );
}
