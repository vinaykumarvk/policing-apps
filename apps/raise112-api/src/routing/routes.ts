// Where they may have gone (FR-ROUTE): the quickest ways out of the area by road, and junctions where a unit could wait.
// A route is what the roads allow, not what anyone saw.
import { createHash } from "node:crypto";
import { metresBetween } from "../geo/repeats";
import { bearing, directionOf, DIRECTIONS, type Direction } from "../leads/direction";
import { pointOf, standing, type Subject } from "../risk/findings";
import { metresToLine, type Point, type RoadMap } from "./roads";

const OUT_M = 5000;
const LEAST_M = 1500;
const WAY_DEG = 45;
/** Two routes are two only when less than half of the later one lies on the earlier. */
const SHARED = 0.5;
const SLOWEST = 2;
const ROUGH_M = 500;
const EXACT_M = 100;
/** main roads up to tertiary: nobody leaves an area through a cul-de-sac */
const MAIN = 4;
const STOP_EVERY_M = 1200;
const STOPS = 3;

export interface StopPoint extends Point {
  /** the junction in the road map */
  node: number;
  roads: string[];
  distanceM: number;
  /** the soonest they could be there, had they left when the call came in */
  soonest: string;
}
export interface EscapeRoute {
  rank: "FIRST" | "SECOND" | "ALTERNATIVE";
  towards: Direction;
  distanceM: number;
  minutes: number;
  /** the longest named stretches, in the order they are driven */
  roads: { name: string; metres: number }[];
  stops: StopPoint[];
  line: Point[];
}
export interface EscapeRoutes {
  /** NO_MAP: the place is outside the road map, or at its edge */
  state: "OK" | "NO_PLACE" | "ROUGH" | "NO_MAP";
  about: string;
  direction: Direction | null;
  confidence: "LOW" | "MEDIUM";
  /** why the confidence is low */
  because: ("NO_DIRECTION" | "PLACE_NOT_EXACT")[];
  /** how far out the routes go */
  outM: number;
  routes: EscapeRoute[];
  map: { source: string; asOf: string } | null;
}

/** A mark of what routes and units rest on: when it changes, an earlier answer is about another call. */
export const routesAbout = (s: Subject): string => createHash("sha256").update(JSON.stringify([pointOf(s), s.place?.accuracyM ?? null, directionOf(standing(s.known).get("direction"))])).digest("hex").slice(0, 16);

const apart = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

/** Routes, units and cameras of one incident rest on the same search, and officers ask again and again. */
const kept = new WeakMap<RoadMap, Map<string, EscapeRoutes>>();
const KEPT = 200;
export function findRoutes(map: RoadMap | null, s: Subject, chosen: Direction | null | undefined): EscapeRoutes {
  if (!map) return search(map, s, chosen);
  const mine = kept.get(map) ?? kept.set(map, new Map()).get(map)!;
  const key = `${routesAbout(s)} ${chosen === undefined ? "SAID" : chosen} ${s.receivedAt}`;
  const old = mine.get(key);
  if (old) return old;
  const found = search(map, s, chosen);
  if (mine.size >= KEPT) mine.delete(mine.keys().next().value!);
  mine.set(key, found);
  return found;
}
function search(map: RoadMap | null, s: Subject, chosen: Direction | null | undefined): EscapeRoutes {
  const scene = pointOf(s);
  const accuracy = s.place?.accuracyM;
  const direction = chosen !== undefined ? chosen : directionOf(standing(s.known).get("direction"));
  const because: EscapeRoutes["because"] = [...(direction ? [] : ["NO_DIRECTION" as const]), ...(accuracy !== undefined && accuracy <= EXACT_M ? [] : ["PLACE_NOT_EXACT" as const])];
  const none = { about: routesAbout(s), direction, because, confidence: because.length ? ("LOW" as const) : ("MEDIUM" as const), outM: 0, routes: [], map: map && { source: map.source, asOf: map.asOf } };
  if (!scene) return { state: "NO_PLACE", ...none };
  if (accuracy === undefined || accuracy >= ROUGH_M) return { state: "ROUGH", ...none };
  const outM = Math.min(OUT_M, Math.floor(map?.toBorder(scene) ?? 0));
  const from = outM >= LEAST_M ? map!.snap(scene) : null;
  if (!map || !from) return { state: "NO_MAP", ...none };

  // junctions come nearest first, so the search ends with the first exit that is too slow; who has left the area has left it
  const exits: { node: number; seconds: number; deg: number }[] = [];
  const outside = map.farFrom(scene, outM);
  const r = map.reach(from, "from", Infinity, (node, seconds, so) => {
    if (exits.length && seconds > exits[0].seconds * SLOWEST) return "END";
    if (!outside(node)) return;
    const deg = bearing(scene, map.node(node));
    if (map.cameBy(so, node) <= MAIN && (!direction || apart(deg, DIRECTIONS.indexOf(direction) * 45) <= WAY_DEG)) exits.push({ node, seconds, deg });
    return "NO_FURTHER";
  });

  const taken: Set<number>[] = [];
  const routes: EscapeRoute[] = [];
  for (const e of exits) {
    if (routes.length === 3) break;
    const parts = map.path(r, e.node).filter((p) => p.metres > 0); // at a junction, the road the scene was put on may not be used at all
    const total = parts.reduce((n, p) => n + p.metres, 0);
    if (taken.some((t) => parts.reduce((n, p) => n + (t.has(p.arc >> 1) ? p.metres : 0), 0) >= total * SHARED)) continue;
    taken.push(new Set(parts.map((p) => p.arc >> 1)));
    const stops: StopPoint[] = [];
    let [metres, last] = [0, 0];
    parts.forEach((p, i) => {
      metres += p.metres;
      if (stops.length === STOPS || metres - last < STOP_EVERY_M) return;
      const meeting = map.meeting(p.to).filter((x) => x.cls <= MAIN && x.name);
      if (meeting.length < 2 && (i < parts.length - 1 || stops.length)) return; // where two named main roads meet; for want of one, the end
      last = metres;
      stops.push({ node: p.to, ...map.node(p.to), roads: meeting.map((x) => x.name).slice(0, 2), distanceM: Math.round(metres), soonest: new Date(s.receivedAt + p.seconds * 1000).toISOString() });
    });
    const roads: { name: string; metres: number }[] = [];
    for (const p of parts) {
      if (!p.name) continue;
      const same = roads.find((x) => x.name === p.name);
      if (same) same.metres += p.metres;
      else roads.push({ name: p.name, metres: p.metres });
    }
    const long = new Set([...roads].sort((a, b) => b.metres - a.metres).slice(0, 5));
    routes.push({
      rank: (["FIRST", "SECOND", "ALTERNATIVE"] as const)[routes.length], towards: DIRECTIONS[Math.round(e.deg / 45) % 8], distanceM: Math.round(total), minutes: Math.max(1, Math.round(e.seconds / 60)),
      roads: roads.filter((x) => long.has(x)), stops, line: parts.flatMap((p, i) => (i ? p.line.slice(1) : p.line)),
    });
  }
  return { state: "OK", ...none, outM, routes };
}

/** The best route that passes within `limitM` of a point. */
export function routeAt(p: Point, routes: EscapeRoute[], limitM: number): EscapeRoute | null {
  return routes.find((r) => metresToLine(p, r.line) <= limitM) ?? null;
}
