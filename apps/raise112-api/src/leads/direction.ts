// Points of the compass: what a caller said, and the direction from one place to another.
import { metresBetween } from "../geo/repeats";

export const DIRECTIONS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
export type Direction = (typeof DIRECTIONS)[number];

const POINT = "(north|south)?[ -]?(east|west)|north|south";
const SAID = new RegExp(`^(?:(?:going|went|gone|fled|ran|rode|drove|moving|heading|escaped|off|away) )*(?:(?:from )?(?:the )?(?:${POINT}) (?:to|towards?) )?(?:(?:to|towards?) )?(?:the )?(?<to>${POINT})(?:wards?|bound)?(?: (?:side|direction))?$`);
/** Only when the caller named a point of the compass and nothing else: "East Marredpally" is a place, "not towards north" is no direction, and "from north" is where they came from. */
export function directionOf(value: string | undefined): Direction | null {
  const to = SAID.exec((value ?? "").toLowerCase().replace(/[.]/g, "").replace(/\s+/g, " ").trim())?.groups?.to.replace(/[ -]/g, "");
  if (!to) return null;
  return (to.replace("north", "N").replace("south", "S").replace("east", "E").replace("west", "W")) as Direction;
}

type Point = { latitude: number; longitude: number };
/** How far and which way from the scene. */
export const fromScene = (scene: Point | null, p: { latitude?: number | null; longitude?: number | null }): { distanceM: number; direction: Direction } | null =>
  scene && p.latitude != null && p.longitude != null ? { distanceM: Math.round(metresBetween(scene, p as Point)), direction: DIRECTIONS[Math.round(bearing(scene, p as Point) / 45) % 8] } : null;
/** Degrees from north. */
export function bearing(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dl = (b.longitude - a.longitude) * rad;
  const y = Math.sin(dl) * Math.cos(b.latitude * rad);
  const x = Math.cos(a.latitude * rad) * Math.sin(b.latitude * rad) - Math.sin(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.cos(dl);
  return (Math.atan2(y, x) / rad + 360) % 360;
}
