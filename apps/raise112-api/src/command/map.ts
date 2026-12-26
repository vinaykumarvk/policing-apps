// The command centre's map (FR-COMMAND): incidents of the caller's own area, and the units and cameras around them.
import { askSources, type SourceConfigs, type SourceStatus } from "@puda/api-integrations";
import type { Pool } from "pg";
import { COMMAND_ROLES, viewFor, type IncidentData } from "../access";
import { inState, recordsOf, UNIT_FRESH_MS } from "../geo/nearby";
import { metresBetween } from "../geo/repeats";
import { countBands, visibleAreas, visibleIncidents, type Caller, type VisibleIncident } from "../incidents";
import { chosenUnits } from "../patrol/advice";
import type { Band } from "../risk/score";
import type { Category } from "../understanding/vocabulary";

export const PERIOD_HOURS = [1, 6, 24, 72, 168, 720] as const;
export const MOST_SHOWN = 300;
/** the roles that see this map may ask for units and cameras near any incident of their area; the map shows no more than that */
export const NEAR_M = 3000;
/** incidents are asked about in groups, so that one far away does not make the question huge */
const GROUP_M = 6000;
const MOST_GROUPS = 8;
const MOST_CAMERAS = 500;

export interface MapFilter { hours: number; area?: string; category?: Category; bands?: Band[] }
type Point = { latitude: number; longitude: number };
export interface CommandMap {
  at: string;
  filter: MapFilter;
  /** the areas to choose from: those with incidents, inside the caller's posting */
  areas: string[];
  incidents: { incidentId: string; areaPath: string; receivedAt: string; category?: string; place?: IncidentData["place"]; band: Band | null; state: "NO_UNIT" | "UNIT" | "CLOSED"; unit: string | null; isDemo: boolean }[];
  /** of the area, kind and period, whichever colours are chosen; NONE: not scored yet */
  counts: Record<Band | "NONE", number>;
  /** more fit than are shown; the most urgent are */
  more: boolean;
  /** null: nobody was asked. left: incidents too far apart to ask around them too; the least urgent */
  around: null | {
    left: number;
    units: { status: SourceStatus; rejected: number; outOfDate: number; list: ({ id: string; callSign: string; type: string; free: boolean; recordTime: string } & Point)[] };
    cameras: { status: SourceStatus; rejected: number; total: number; working: number; list: ({ id: string; name: string; working: boolean; anpr: boolean } & Point)[] };
  };
  /** the newest reading of each watched vehicle */
  readings: ({ incidentId: string; registration: string; seenAt: string } & Point)[];
}

const pointOf = (i: VisibleIncident): Point | null => {
  const p = i.data.place;
  return p?.latitude !== undefined && p.longitude !== undefined && inState({ latitude: p.latitude, longitude: p.longitude }) ? { latitude: p.latitude, longitude: p.longitude } : null;
};

export async function commandMap(pool: Pool, cfgs: SourceConfigs, who: Caller, f: MapFilter, now = Date.now()): Promise<CommandMap> {
  const c: Caller = { ...who, roles: who.roles.filter((r) => COMMAND_ROLES.includes(r)) };
  const [rows, areas, counts] = await Promise.all([
    visibleIncidents(pool, c, { limit: MOST_SHOWN + 1, filter: { since: new Date(now - f.hours * 3_600_000), area: f.area, category: f.category, bands: f.bands } }),
    visibleAreas(pool, c),
    countBands(pool, c, { since: new Date(now - f.hours * 3_600_000), area: f.area, category: f.category }),
  ]);
  const shown = rows.slice(0, MOST_SHOWN);
  const ids = shown.map((i) => i.incidentId);
  const points = shown.flatMap((i) => pointOf(i) ?? []);
  const [units, closed, seen, around] = await Promise.all([
    chosenUnits(pool, ids),
    pool.query("SELECT incident_id FROM raise112.incident_feedback WHERE incident_id = ANY($1::uuid[])", [ids]),
    pool.query(
      `SELECT DISTINCT ON (w.watch_id) w.incident_id, w.registration, s.seen_at, s.sighting FROM raise112.vehicle_watch w JOIN raise112.vehicle_sighting s USING (watch_id)
        WHERE w.incident_id = ANY($1::uuid[]) AND w.ends_at > clock_timestamp() AND s.sighting->>'latitude' IS NOT NULL AND s.sighting->>'longitude' IS NOT NULL ORDER BY w.watch_id, s.seen_at DESC`, [ids]),
    aroundOf(cfgs, points, now),
  ]);
  const over = new Set(closed.rows.map((x) => x.incident_id));
  return {
    at: new Date(now).toISOString(), filter: f, areas, counts, more: rows.length > MOST_SHOWN, around,
    incidents: shown.map((i) => {
      const v = viewFor(i.via, { ...i.data, category: i.category ?? undefined }).data;
      const unit = units.get(i.incidentId);
      return { incidentId: i.incidentId, areaPath: i.areaPath, receivedAt: i.receivedAt, category: v.category, place: v.place, band: i.band, state: over.has(i.incidentId) ? "CLOSED" : unit ? "UNIT" : "NO_UNIT", unit: unit?.callSign ?? null, isDemo: i.isDemo };
    }),
    readings: seen.rows.map((x) => ({ incidentId: x.incident_id, registration: x.registration, seenAt: x.seen_at.toISOString(), latitude: x.sighting.latitude, longitude: x.sighting.longitude })),
  };
}

async function aroundOf(cfgs: SourceConfigs, points: Point[], now: number): Promise<CommandMap["around"]> {
  if (!points.length) return null;
  const groups: Point[][] = [];
  let left = 0;
  for (const p of points) {
    const near = groups.find((g) => metresBetween(g[0], p) <= GROUP_M);
    if (near) near.push(p);
    else if (groups.length < MOST_GROUPS) groups.push([p]);
    else left++;
  }
  const asked = await Promise.all(groups.map((g) => askSources(cfgs, ["units", "cameras"], { incidentId: "command-centre", at: new Date(now).toISOString(), category: null, location: { ...g[0], radiusM: GROUP_M + NEAR_M } })));
  const shown = groups.flat();
  const nearest = (p: Point) => Math.min(...shown.map((q) => metresBetween(p, q)));
  // one group without an answer makes the whole not known: a smaller number would look like all there is
  const told = (id: "units" | "cameras") => { const all = asked.map((a) => a.find((x) => x.source === id)!); return { status: all.find((a) => a.status !== "ok")?.status ?? ("ok" as const), rejected: all.reduce((n, a) => n + a.rejected, 0) }; };
  const answers = asked.flat();
  const once = <T extends { id: string }>(rows: T[]) => [...new Map(rows.map((x) => [x.id, x])).values()];
  const rowsOf = <K extends "units" | "cameras">(id: K) => (told(id).status === "ok" ? once(answers.flatMap((a) => (a.source === id ? recordsOf([a], id) ?? [] : []))) : []);
  const units = rowsOf("units").filter((u) => nearest(u.data) <= NEAR_M);
  const fresh = units.filter((u) => now - Date.parse(u.recordTime) <= UNIT_FRESH_MS);
  const cameras = rowsOf("cameras").map((r) => ({ r, m: nearest(r.data) })).filter((x) => x.m <= NEAR_M).sort((a, b) => a.m - b.m || (a.r.id < b.r.id ? -1 : 1)).map((x) => x.r);
  return {
    left,
    units: { ...told("units"), outOfDate: units.length - fresh.length, list: fresh.map(({ id, recordTime, data: d }) => ({ id, recordTime, callSign: d.callSign, type: d.type, free: d.status === "free", latitude: d.latitude, longitude: d.longitude })) },
    cameras: { ...told("cameras"), total: cameras.length, working: cameras.filter((r) => r.data.working).length, list: cameras.slice(0, MOST_CAMERAS).map(({ id, data: d }) => ({ id, name: d.name, working: d.working, anpr: d.kind === "anpr", latitude: d.latitude, longitude: d.longitude })) },
  };
}
