// The command centre's map (FR-COMMAND): incidents of the caller's own area, and the units and cameras around them.
import { askSources, type SourceConfigs, type SourceStatus } from "@puda/api-integrations";
import type { Pool } from "pg";
import { COMMAND_ROLES, viewFor, type IncidentData } from "../access";
import { inState, recordsOf, UNIT_FRESH_MS } from "../geo/nearby";
import { metresBetween } from "../geo/repeats";
import { visibleAreas, visibleIncidents, type Caller, type VisibleIncident } from "../incidents";
import { chosenUnits } from "../patrol/advice";
import type { Band } from "../risk/score";
import type { Category } from "../understanding/vocabulary";

export const PERIOD_HOURS = [1, 6, 24, 72, 168, 720] as const;
export const MOST_SHOWN = 300;
/** the roles that see this map may ask for units and cameras near any incident of their area; the map shows no more than that */
export const NEAR_M = 3000;
const MOST_ASKED_M = 50_000;
const MOST_CAMERAS = 500;

export interface MapFilter { hours: number; area?: string; category?: Category; bands?: Band[] }
type Point = { latitude: number; longitude: number };
export interface CommandMap {
  at: string;
  filter: MapFilter;
  /** the areas to choose from: those with incidents, inside the caller's posting */
  areas: string[];
  incidents: { incidentId: string; areaPath: string; receivedAt: string; category?: string; place?: IncidentData["place"]; band: Band | null; state: "NO_UNIT" | "UNIT" | "CLOSED"; unit: string | null; isDemo: boolean }[];
  /** more fit than are shown; the most urgent are */
  more: boolean;
  /** null: nobody was asked. FAR: the incidents lie too far apart for one question */
  around: null | "FAR" | {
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
  const [rows, areas] = await Promise.all([
    visibleIncidents(pool, c, { limit: MOST_SHOWN + 1, filter: { since: new Date(now - f.hours * 3_600_000), area: f.area, category: f.category, bands: f.bands } }),
    visibleAreas(pool, c),
  ]);
  const shown = rows.slice(0, MOST_SHOWN);
  const ids = shown.map((i) => i.incidentId);
  const points = shown.flatMap((i) => pointOf(i) ?? []);
  const [units, closed, seen, around] = await Promise.all([
    chosenUnits(pool, ids),
    pool.query("SELECT incident_id FROM raise112.incident_feedback WHERE incident_id = ANY($1::uuid[])", [ids]),
    pool.query(
      `SELECT DISTINCT ON (w.watch_id) w.incident_id, w.registration, s.seen_at, s.sighting FROM raise112.vehicle_watch w JOIN raise112.vehicle_sighting s USING (watch_id)
        WHERE w.incident_id = ANY($1::uuid[]) AND w.ends_at > clock_timestamp() AND s.sighting->>'latitude' IS NOT NULL ORDER BY w.watch_id, s.seen_at DESC`, [ids]),
    aroundOf(cfgs, points, now),
  ]);
  const over = new Set(closed.rows.map((x) => x.incident_id));
  return {
    at: new Date(now).toISOString(), filter: f, areas, more: rows.length > MOST_SHOWN, around,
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
  const mid = (k: keyof Point) => (Math.min(...points.map((p) => p[k])) + Math.max(...points.map((p) => p[k]))) / 2;
  const centre = { latitude: mid("latitude"), longitude: mid("longitude") };
  const radiusM = Math.ceil(Math.max(...points.map((p) => metresBetween(centre, p))) + NEAR_M);
  if (radiusM > MOST_ASKED_M) return "FAR";
  const answers = await askSources(cfgs, ["units", "cameras"], { incidentId: "command-centre", at: new Date(now).toISOString(), category: null, location: { ...centre, radiusM } });
  const nearest = (p: Point) => Math.min(...points.map((q) => metresBetween(p, q)));
  const told = (id: "units" | "cameras") => { const a = answers.find((x) => x.source === id); return { status: a?.status ?? ("unavailable" as const), rejected: a?.rejected ?? 0 }; };
  const units = (recordsOf(answers, "units") ?? []).filter((u) => nearest(u.data) <= NEAR_M);
  const fresh = units.filter((u) => now - Date.parse(u.recordTime) <= UNIT_FRESH_MS);
  const cameras = (recordsOf(answers, "cameras") ?? []).map((r) => ({ r, m: nearest(r.data) })).filter((x) => x.m <= NEAR_M).sort((a, b) => a.m - b.m || (a.r.id < b.r.id ? -1 : 1)).map((x) => x.r);
  return {
    units: { ...told("units"), outOfDate: units.length - fresh.length, list: fresh.map(({ id, recordTime, data: d }) => ({ id, recordTime, callSign: d.callSign, type: d.type, free: d.status === "free", latitude: d.latitude, longitude: d.longitude })) },
    cameras: { ...told("cameras"), total: cameras.length, working: cameras.filter((r) => r.data.working).length, list: cameras.slice(0, MOST_CAMERAS).map(({ id, data: d }) => ({ id, name: d.name, working: d.working, anpr: d.kind === "anpr", latitude: d.latitude, longitude: d.longitude })) },
  };
}
