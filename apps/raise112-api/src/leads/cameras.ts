// Which cameras to look at first (FR-08, FR-09): those at the scene and those on the likely ways out. Where the road map does
// not reach, "on the way out" is the reported direction as the crow flies.
import { createHash } from "node:crypto";
import { askSources, type SourceConfigs, type SourceData, type SourceStatus } from "@puda/api-integrations";
import { recordsOf } from "../geo/nearby";
import { metresBetween } from "../geo/repeats";
import { pointOf, standing, type Subject } from "../risk/findings";
import { myTurn, type RoadMap } from "../routing/roads";
import { findRoutes, routeAt } from "../routing/routes";
import { bearing, directionOf, DIRECTIONS, type Direction } from "./direction";

export const CAMERA_RINGS_M = [100, 250, 500] as const;
const NEAR_M = CAMERA_RINGS_M[2];
const WAY_M = 2000;
const WAY_DEG = 30;
/** a camera this close to a road can see it */
const ROADSIDE_M = 60;
const ROUTE_POINTS = { FIRST: 25, SECOND: 20, ALTERNATIVE: 15 } as const;
/** with no direction known the routes are a guess, and one is as good as another */
const GUESS_POINTS = 10;
/** Half of what an ordinary camera sees to either side. */
const VIEW_DEG = 45;
const SCENE_M = 50;
const LISTED = 40;
const FAULTY_LISTED = 20;
const CHECKED_MS = 60 * 60_000;
const [BEFORE_MS, AFTER_MS] = [30 * 60_000, 15 * 60_000];
export const CAMERA_POINTS = { distance: 30, view: 25, way: 25, kind: 10, checked: 10 } as const;

export interface CameraLead {
  id: string;
  name: string;
  distanceM: number;
  /** SCENE, the smallest ring it lies in, or farther off: ROUTE on a likely road out, WAY in the direction of escape as the crow flies */
  where: "SCENE" | "100" | "250" | "500" | "ROUTE" | "WAY";
  working: boolean;
  /** how useful it is likely to be, of 100. Not a probability */
  points: number;
  reasons: { part: keyof typeof CAMERA_POINTS | "route"; points: number; max: number; value: string }[];
  kind: SourceData["cameras"]["kind"] | null;
  owner: SourceData["cameras"]["owner"] | null;
  /** when the source last recorded whether it works */
  checkedAt: string;
}
const RINGS: CameraLead["where"][] = ["SCENE", "100", "250", "500", "ROUTE", "WAY"];
export interface Cameras {
  state: "OK" | "NO_PLACE" | "ROUGH";
  about: string;
  accuracyM: number | null;
  direction: Direction | null;
  /** ROADS: likely routes were used. STRAIGHT: the map does not reach here */
  way: "ROADS" | "STRAIGHT" | null;
  /** the recordings to ask for */
  footage: { from: string; to: string };
  source: { status: SourceStatus; rejected: number; retrievedAt: string } | null;
  /** the wider question, for cameras on the way out. null: not asked. When it fails, those at the scene still stand */
  wayStatus: SourceStatus | null;
  /** null: not known. working: as last recorded */
  rings: { radiusM: number; cameras: number | null; working: number | null }[];
  cameras: CameraLead[];
  total: number;
}

/** A mark of what the ranking rests on: when it changes, an earlier answer is about another call. */
export const camerasAbout = (s: Subject): string => createHash("sha256").update(JSON.stringify([pointOf(s), s.place?.accuracyM ?? null, directionOf(standing(s.known).get("direction"))])).digest("hex").slice(0, 16);

const apart = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

export async function findCameras(cfgs: SourceConfigs, s: Subject, chosen: Direction | null | undefined, map: RoadMap | null = null, now = Date.now()): Promise<Cameras> {
  const scene = pointOf(s);
  const accuracy = s.place?.accuracyM;
  const direction = chosen !== undefined ? chosen : directionOf(standing(s.known).get("direction"));
  const footage = { from: new Date(s.receivedAt - BEFORE_MS).toISOString(), to: new Date(s.receivedAt + AFTER_MS).toISOString() };
  const none = { about: camerasAbout(s), accuracyM: accuracy ?? null, direction, way: null, footage, source: null, wayStatus: null, rings: CAMERA_RINGS_M.map((radiusM) => ({ radiusM, cameras: null, working: null })), cameras: [], total: 0 };
  if (!scene) return { state: "NO_PLACE", ...none };
  if (accuracy === undefined || accuracy >= NEAR_M) return { state: "ROUGH", ...none };

  await myTurn();
  const out = findRoutes(map, s, direction);
  const way = out.routes.length ? "ROADS" : direction ? "STRAIGHT" : null;
  const ask = async (radiusM: number) => (await askSources(cfgs, ["cameras"], { incidentId: s.incidentId, at: new Date(s.receivedAt).toISOString(), category: null, location: { ...scene, radiusM } }))[0];
  // asked apart: in a dense part of the city the wide answer can be too long to read, and must not take the scene's cameras with it
  const [close, wide] = await Promise.all([ask(NEAR_M), way ? ask(way === "ROADS" ? out.outM : WAY_M) : null]);
  const a = close.status !== "ok" && wide?.status === "ok" ? wide : close; // the wide circle holds the scene too
  const near = recordsOf([a], "cameras");
  const rows = near && [...new Map([...(wide ? (recordsOf([wide], "cameras") ?? []) : []), ...near].map((r) => [r.id, r])).values()];
  const found = (rows ?? []).flatMap(({ id, recordTime, data: d }): CameraLead[] => {
    const m = Math.round(metresBetween(scene, d));
    // closer than the place is exact, nobody can say on which side of the scene the camera stands
    const sided = m > accuracy;
    const route = sided ? routeAt(d, out.routes, ROADSIDE_M) : null;
    const onWay = way === "STRAIGHT" && !!direction && sided && apart(bearing(scene, d), DIRECTIONS.indexOf(direction) * 45) <= WAY_DEG;
    if (!route && m > (onWay ? WAY_M : NEAR_M)) return [];
    const where = m <= SCENE_M || (m <= accuracy && accuracy <= 100) ? "SCENE" : m <= 100 ? "100" : m <= 250 ? "250" : m <= NEAR_M ? "500" : route ? "ROUTE" : "WAY";
    // "yes" and "no" only when they hold wherever inside its error the place really is; otherwise not known
    const off = d.facingDeg === undefined || !sided ? null : apart(d.facingDeg, bearing(d, scene));
    const error = sided ? (Math.asin(accuracy / m) * 180) / Math.PI : 180;
    const no = (d.viewM !== undefined && m > d.viewM + accuracy) || (off !== null && off > VIEW_DEG + error);
    const view = no ? "no" : d.viewM !== undefined && m + accuracy <= d.viewM && off !== null && off + error <= VIEW_DEG ? "yes" : "unknown";
    const checked = now - Date.parse(recordTime) <= CHECKED_MS;
    const reasons: CameraLead["reasons"] = [
      { part: "distance", points: where === "SCENE" ? 30 : where === "100" ? 25 : where === "250" ? 15 : where === "500" ? 8 : 0, max: CAMERA_POINTS.distance, value: String(m) },
      { part: "view", points: view === "yes" ? 25 : view === "unknown" ? 10 : 0, max: CAMERA_POINTS.view, value: view },
      ...(route ? [{ part: "route" as const, points: direction ? ROUTE_POINTS[route.rank] : GUESS_POINTS, max: CAMERA_POINTS.way, value: route.rank }] : []),
      ...(onWay ? [{ part: "way" as const, points: 25, max: CAMERA_POINTS.way, value: direction }] : []),
      ...(d.kind === "junction" || d.kind === "anpr" ? [{ part: "kind" as const, points: 10, max: CAMERA_POINTS.kind, value: d.kind }] : []),
      { part: "checked", points: checked ? 10 : 0, max: CAMERA_POINTS.checked, value: checked ? "recent" : "old" },
    ];
    return [{ id, name: d.name, distanceM: m, where, working: d.working, points: reasons.reduce((n, r) => n + r.points, 0), reasons, kind: d.kind ?? null, owner: d.owner ?? null, checkedAt: recordTime }];
  });
  // faulty ones last, whatever their points (AC-09-2)
  found.sort((x, y) => Number(y.working) - Number(x.working) || y.points - x.points || x.distanceM - y.distanceM || (x.id < y.id ? -1 : 1));
  const faulty = found.filter((c) => !c.working); // listed after the others, never cut off by them
  const works = found.filter((c) => c.working);
  const first = new Set([...works].sort((x, y) => RINGS.indexOf(x.where) - RINGS.indexOf(y.where)).slice(0, LISTED)); // filled ring by ring: those around the scene are never cut off
  const within = (r: number) => found.filter((c) => c.distanceM <= r);
  return {
    state: "OK", about: none.about, accuracyM: accuracy, direction, way, footage, source: { status: a.status, rejected: Math.max(a.rejected, wide?.rejected ?? 0), retrievedAt: a.retrievedAt }, wayStatus: wide?.status ?? null,
    rings: CAMERA_RINGS_M.map((radiusM) => (rows && accuracy < radiusM ? { radiusM, cameras: within(radiusM).length, working: within(radiusM).filter((c) => c.working).length } : { radiusM, cameras: null, working: null })),
    cameras: [...works.filter((c) => first.has(c)), ...faulty.slice(0, FAULTY_LISTED)], total: found.length,
  };
}
