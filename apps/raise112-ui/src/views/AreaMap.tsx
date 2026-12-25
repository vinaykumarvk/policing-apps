// The command centre's map. It is drawn here from our own road data: no map company learns where incidents are.
// What it shows also stands in the lists below it, so nothing depends on seeing or touching it.
import { memo, useMemo, useRef, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import type { CommandMap, Hotspot, RoadLines } from "../api";

type Place = { latitude: number; longitude: number };
/** middle, and metres from there to the nearer edge */
export interface MapView extends Place { r: number }
export interface Layers { units: boolean; cameras: boolean; hotspots: boolean }
const M = 111_195;
const [NEAREST_M, FARTHEST_M] = [300, 60_000];
/** half of a 44 px target */
const TAP_PX = 22;
const DRAG_PX = 6;
/** a place known less exactly than this is drawn open */
const EXACT_M = 500;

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

export function AreaMap({ map, hotspots, roads, view, layers, chosen, onView, onPick }: {
  map: CommandMap; hotspots: Hotspot[]; roads: RoadLines | null; view: MapView; layers: Layers;
  chosen: string[]; onView: (v: MapView) => void; onPick: (ids: string[]) => void;
}) {
  const { t } = useTranslation();
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ x: number; y: number; from: MapView; moved: boolean } | null>(null);
  // everything is drawn once around a fixed point; moving the map only moves the window
  const first = useRef<Place>({ latitude: view.latitude, longitude: view.longitude });
  const box = roads?.box;
  const origin = useMemo(() => (box ? { latitude: (box[0] + box[2]) / 2, longitude: (box[1] + box[3]) / 2 } : first.current), [box]);
  const xy = flat(origin);
  const [cx, cy] = xy(view);
  const { r } = view;
  const back = (x: number, y: number): Place => ({ latitude: origin.latitude - y / M, longitude: origin.longitude + x / (M * Math.cos((origin.latitude * Math.PI) / 180)) });
  const around = map.around && map.around !== "FAR" ? map.around : null;
  const s = r / 20;
  const rect = () => svg.current!.getBoundingClientRect();
  const perPx = (b: DOMRect) => (2 * r) / Math.max(1, Math.min(b.width, b.height));

  const down = (e: PointerEvent) => { if (e.isPrimary && e.button === 0) drag.current = { x: e.clientX, y: e.clientY, from: view, moved: false }; };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || !e.isPrimary) return;
    const [dx, dy] = [e.clientX - d.x, e.clientY - d.y];
    if (!d.moved && Math.hypot(dx, dy) < DRAG_PX) return;
    if (!d.moved) svg.current!.setPointerCapture?.(e.pointerId);
    d.moved = true;
    const [x, y] = xy(d.from);
    const k = perPx(rect());
    onView({ ...back(x - dx * k, y - dy * k), r });
  };
  const up = (e: PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.moved) return;
    const b = rect();
    const k = perPx(b);
    const [x, y] = [cx + (e.clientX - b.left - b.width / 2) * k, cy + (e.clientY - b.top - b.height / 2) * k];
    const near = map.incidents.flatMap((i) => {
      const p = placed(i);
      if (!p) return [];
      const [a, c] = xy(p);
      const m = Math.hypot(a - x, c - y);
      return m <= TAP_PX * k ? [{ id: i.incidentId, m }] : [];
    }).sort((a, c) => a.m - c.m);
    onPick(near.map((n) => n.id));
    if (!near.length) onView({ ...back(x, y), r }); // the way to move the map without dragging
  };

  const mark = (p: Place) => { const [x, y] = xy(p); return `translate(${x} ${y})`; };
  return (
    <svg ref={svg} className="r-map" viewBox={`${cx - r} ${cy - r} ${2 * r} ${2 * r}`} role="img" aria-label={t("command.map_label", { n: map.incidents.filter(placed).length })}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; }}>
      {roads && <Roads roads={roads} origin={origin} />}
      {layers.hotspots && hotspots.map((h, n) => (
        <g key={`${h.latitude},${h.longitude}`} transform={mark(h)} data-mark="hotspot">
          <circle r={h.radiusM} className={`r-map__hot r-map__hot--${h.strength.toLowerCase()}`} />
          <text y={-h.radiusM - s * 0.4} fontSize={s * 1.6} className="r-map__text">{t("command.spot", { n: n + 1 })}</text>
        </g>
      ))}
      {layers.cameras && around?.cameras.list.map((c) => (
        <g key={c.id} transform={mark(c)} data-mark="camera">
          <rect x={-s * 0.35} y={-s * 0.35} width={s * 0.7} height={s * 0.7} className={c.working ? "r-map__camera" : "r-map__camera r-map__camera--off"} />
        </g>
      ))}
      {layers.units && around?.units.list.map((u) => (
        <g key={u.id} transform={mark(u)} data-mark="unit">
          <path d={`M0 ${-s} L${s * 0.9} ${s * 0.7} L${-s * 0.9} ${s * 0.7}Z`} className={u.free ? "r-map__unit" : "r-map__unit r-map__unit--busy"} />
        </g>
      ))}
      {map.readings.map((x) => (
        <g key={x.incidentId + x.registration} transform={mark(x)} data-mark="reading">
          <path d={`M0 ${-s} L${s} 0 L0 ${s} L${-s} 0Z`} className="r-map__reading" />
        </g>
      ))}
      {[...map.incidents].reverse().map((i) => { // the most urgent last, so that they lie on top
        const p = placed(i);
        if (!p) return null;
        const rough = i.place?.accuracyM === undefined || i.place.accuracyM > EXACT_M;
        return (
          <g key={i.incidentId} transform={mark(p)} data-mark="incident" className={`r-map__call r-map__call--${(i.band ?? "none").toLowerCase()}${rough ? " r-map__call--rough" : ""}${i.state === "CLOSED" ? " r-map__call--closed" : ""}`}>
            {chosen.includes(i.incidentId) && <circle r={s * 1.7} className="r-map__chosen" />}
            <circle r={s} />
            <text y={s * 0.45} fontSize={s * 1.3}>{i.band ? t(`command.letter.${i.band}`) : "?"}</text>
          </g>
        );
      })}
    </svg>
  );
}
