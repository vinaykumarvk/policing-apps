// Which cameras to look at first (FR-08, FR-09). Roads are not known yet: "on the way out" is the reported direction as the
// crow flies, until the route engine gives real roads.
import { createHash } from "node:crypto";
import { askSources, type SourceConfigs, type SourceData, type SourceStatus } from "@puda/api-integrations";
import { recordsOf } from "../geo/nearby";
import { metresBetween } from "../geo/repeats";
import { pointOf, standing, type Subject } from "../risk/findings";

export const DIRECTIONS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
export type Direction = (typeof DIRECTIONS)[number];
export const CAMERA_RINGS_M = [100, 250, 500] as const;
const NEAR_M = CAMERA_RINGS_M[2];
const WAY_M = 2000;
const WAY_DEG = 30;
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
  /** SCENE, the smallest ring it lies in, or WAY when it is farther off in the direction of escape */
  where: "SCENE" | "100" | "250" | "500" | "WAY";
  working: boolean;
  /** how useful it is likely to be, of 100. Not a probability */
  points: number;
  reasons: { part: keyof typeof CAMERA_POINTS; points: number; max: number; value: string }[];
  kind: SourceData["cameras"]["kind"] | null;
  owner: SourceData["cameras"]["owner"] | null;
  /** when the source last recorded whether it works */
  checkedAt: string;
}
export interface Cameras {
  state: "OK" | "NO_PLACE" | "ROUGH";
  about: string;
  accuracyM: number | null;
  direction: Direction | null;
  /** the recordings to ask for */
  footage: { from: string; to: string };
  source: { status: SourceStatus; rejected: number; retrievedAt: string } | null;
  /** null: not known. working: as last recorded */
  rings: { radiusM: number; cameras: number | null; working: number | null }[];
  cameras: CameraLead[];
  total: number;
}

const POINT = "(north|south)?[ -]?(east|west)|north|south";
const SAID = new RegExp(`^(?:(?:going|went|gone|fled|ran|rode|drove|moving|heading|escaped|off|away) )*(?:(?:from )?(?:the )?(?:${POINT}) (?:to|towards?) )?(?:(?:to|towards?) )?(?:the )?(?<to>${POINT})(?:wards?|bound)?(?: (?:side|direction))?$`);
/** Only when the caller named a point of the compass and nothing else: "East Marredpally" is a place, "not towards north" is no direction, and "from north" is where they came from. */
export function directionOf(value: string | undefined): Direction | null {
  const to = SAID.exec((value ?? "").toLowerCase().replace(/[.]/g, "").replace(/\s+/g, " ").trim())?.groups?.to.replace(/[ -]/g, "");
  if (!to) return null;
  return (to.replace("north", "N").replace("south", "S").replace("east", "E").replace("west", "W")) as Direction;
}

/** A mark of what the ranking rests on: when it changes, an earlier answer is about another call. */
export const camerasAbout = (s: Subject): string => createHash("sha256").update(JSON.stringify([pointOf(s), s.place?.accuracyM ?? null, directionOf(standing(s.known).get("direction"))])).digest("hex").slice(0, 16);

type Point = { latitude: number; longitude: number };
/** Degrees from north. */
export function bearing(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dl = (b.longitude - a.longitude) * rad;
  const y = Math.sin(dl) * Math.cos(b.latitude * rad);
  const x = Math.cos(a.latitude * rad) * Math.sin(b.latitude * rad) - Math.sin(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.cos(dl);
  return (Math.atan2(y, x) / rad + 360) % 360;
}
const apart = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

export async function findCameras(cfgs: SourceConfigs, s: Subject, chosen: Direction | null | undefined, now = Date.now()): Promise<Cameras> {
  const scene = pointOf(s);
  const accuracy = s.place?.accuracyM;
  const direction = chosen !== undefined ? chosen : directionOf(standing(s.known).get("direction"));
  const footage = { from: new Date(s.receivedAt - BEFORE_MS).toISOString(), to: new Date(s.receivedAt + AFTER_MS).toISOString() };
  const none = { about: camerasAbout(s), accuracyM: accuracy ?? null, direction, footage, source: null, rings: CAMERA_RINGS_M.map((radiusM) => ({ radiusM, cameras: null, working: null })), cameras: [], total: 0 };
  if (!scene) return { state: "NO_PLACE", ...none };
  if (accuracy === undefined || accuracy >= NEAR_M) return { state: "ROUGH", ...none };

  const [a] = await askSources(cfgs, ["cameras"], { incidentId: s.incidentId, at: new Date(s.receivedAt).toISOString(), category: null, location: { ...scene, radiusM: direction ? WAY_M : NEAR_M } });
  const rows = recordsOf([a], "cameras");
  const found = (rows ?? []).flatMap(({ id, recordTime, data: d }): CameraLead[] => {
    const m = Math.round(metresBetween(scene, d));
    // closer than the place is exact, nobody can say on which side of the scene the camera stands
    const sided = m > accuracy;
    const onWay = !!direction && sided && apart(bearing(scene, d), DIRECTIONS.indexOf(direction) * 45) <= WAY_DEG;
    if (m > (onWay ? WAY_M : NEAR_M)) return [];
    const where = m <= SCENE_M || (m <= accuracy && accuracy <= 100) ? "SCENE" : m <= 100 ? "100" : m <= 250 ? "250" : m <= NEAR_M ? "500" : "WAY";
    // "yes" and "no" only when they hold wherever inside its error the place really is; otherwise not known
    const off = d.facingDeg === undefined || !sided ? null : apart(d.facingDeg, bearing(d, scene));
    const error = sided ? (Math.asin(accuracy / m) * 180) / Math.PI : 180;
    const no = (d.viewM !== undefined && m > d.viewM + accuracy) || (off !== null && off > VIEW_DEG + error);
    const view = no ? "no" : d.viewM !== undefined && m + accuracy <= d.viewM && off !== null && off + error <= VIEW_DEG ? "yes" : "unknown";
    const checked = now - Date.parse(recordTime) <= CHECKED_MS;
    const reasons: CameraLead["reasons"] = [
      { part: "distance", points: where === "SCENE" ? 30 : where === "100" ? 25 : where === "250" ? 15 : where === "500" ? 8 : 0, max: CAMERA_POINTS.distance, value: String(m) },
      { part: "view", points: view === "yes" ? 25 : view === "unknown" ? 10 : 0, max: CAMERA_POINTS.view, value: view },
      ...(onWay ? [{ part: "way" as const, points: 25, max: CAMERA_POINTS.way, value: direction }] : []),
      ...(d.kind === "junction" || d.kind === "anpr" ? [{ part: "kind" as const, points: 10, max: CAMERA_POINTS.kind, value: d.kind }] : []),
      { part: "checked", points: checked ? 10 : 0, max: CAMERA_POINTS.checked, value: checked ? "recent" : "old" },
    ];
    return [{ id, name: d.name, distanceM: m, where, working: d.working, points: reasons.reduce((n, r) => n + r.points, 0), reasons, kind: d.kind ?? null, owner: d.owner ?? null, checkedAt: recordTime }];
  });
  // faulty ones last, whatever their points (AC-09-2)
  found.sort((x, y) => Number(y.working) - Number(x.working) || y.points - x.points || x.distanceM - y.distanceM || (x.id < y.id ? -1 : 1));
  const faulty = found.filter((c) => !c.working); // listed after the others, never cut off by them
  const within = (r: number) => found.filter((c) => c.distanceM <= r);
  return {
    state: "OK", about: none.about, accuracyM: accuracy, direction, footage, source: { status: a.status, rejected: a.rejected, retrievedAt: a.retrievedAt },
    rings: CAMERA_RINGS_M.map((radiusM) => (rows && accuracy < radiusM ? { radiusM, cameras: within(radiusM).length, working: within(radiusM).filter((c) => c.working).length } : { radiusM, cameras: null, working: null })),
    cameras: [...found.filter((c) => c.working).slice(0, LISTED), ...faulty.slice(0, FAULTY_LISTED)], total: found.length,
  };
}
