// What happened near an incident, from the source systems' own records (FR-05, FR-06). Counts only: no person is named.
// null always means "not known" (a source did not answer, or the place is too vague). It is never shown as zero.
import { askSources, type SourceAnswer, type SourceConfigs, type SourceId, type SourceRecord, type SourceStatus } from "@puda/api-integrations";
import type { IncidentData } from "../access";
import { CATEGORIES } from "../understanding/vocabulary";
import { DAY, festivalsListed, findRepeats, metresBetween, type Repeats } from "./repeats";

export const RINGS_M = [1000, 2000, 3000] as const;
export const PERIOD_DAYS = [1, 7, 30, 90, 180, 365] as const;
export const MAX_DAYS = 1096;
const ASKED = ["calls112", "cctns", "techdatum", "cameras", "units"] as const satisfies readonly SourceId[];
/** An older unit position is not where the unit is now (AC-PAT-2). */
export const UNIT_FRESH_MS = 5 * 60_000;
const LISTED = 50;

export interface NearbyFilter {
  radiusM: number;
  from: number;
  to: number;
  /** null: every category */
  category: string | null;
  mo: string | null;
}
interface Place {
  incidentId: string;
  sourceRef?: string;
  place?: IncidentData["place"];
}
type Counted = "calls" | "firs" | "hotspots" | "cameras" | "units";
export interface Nearby {
  place: { use: "EXACT" | "ROUGH" | "NONE"; accuracyM: number | null };
  filter: { radiusM: number; from: string; to: string; category: string | null; mo: string | null };
  /** the sources were asked about this distance */
  askedM: number;
  /** rejected: records that could not be read or carry a category we do not know, so its counts may be too low */
  sources: { source: SourceId; status: SourceStatus; rejected: number; retrievedAt: string }[];
  rings: ({ radiusM: number } & Record<Counted, number | null>)[];
  periods: { days: number; calls: number | null; firs: number | null }[];
  /** FIRs whose place is only the police station's: counted here and nowhere else (AC-05-3) */
  stationOnly: { total: number; stations: { stationPath: string; count: number }[] } | null;
  unitsOutOfDate: number | null;
  /** nearest first. A call and the FIR made from it may both be here: the sources do not say which belong together */
  items: { kind: "call" | "fir"; id: string; firNo?: string; category: string; at: string; timeOf: "event" | "record"; distanceM: number; mo: string[] }[];
  itemsTotal: number | null;
  mos: { mo: string; count: number }[];
  /** worked out for each source by itself, so that a call and its FIR are not counted as two */
  repeats: { calls: Repeats | null; firs: Repeats | null; festivalsListed: boolean };
}

export type Similar = { id: string; at: number; timed: boolean; category: string; mo: string[]; distanceM: number; latitude: number; longitude: number; firNo?: string };
/** Telangana with a margin. A point outside, such as 0,0, is an error in the call and not a place. */
export const inState = (p: { latitude: number; longitude: number }) => p.latitude > 15.5 && p.latitude < 20.2 && p.longitude > 76.9 && p.longitude < 81.7;
/** Sources write "Chain Snatching" and "chain-snatching" for the same thing. */
export const named = (category: string) => category.trim().toLowerCase().replace(/[\s-]+/g, "_");
export const isKnownCategory = (category: string) => (CATEGORIES as readonly string[]).includes(named(category));
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const sceneOf = ({ place }: Place) => (place?.latitude !== undefined && place.longitude !== undefined && inState({ latitude: place.latitude, longitude: place.longitude }) ? { latitude: place.latitude, longitude: place.longitude } : null);

export async function findNearby(cfgs: SourceConfigs, incident: Place, f: NearbyFilter, now = Date.now()): Promise<Nearby> {
  const scene = sceneOf(incident);
  const answers = scene
    ? await askSources(cfgs, ASKED, {
        incidentId: incident.incidentId, at: new Date(f.to).toISOString(), category: f.category,
        location: { ...scene, radiusM: Math.max(f.radiusM, RINGS_M[2]) },
      })
    : [];
  return summarise(answers, incident, f, now);
}

export function recordsOf<K extends SourceId>(answers: SourceAnswer[], source: K): SourceRecord<K>[] | null {
  const a = answers.find((x) => x.source === source) as SourceAnswer<K> | undefined;
  if (a?.status !== "ok") return null;
  return [...new Map([...a.records].sort((x, y) => Date.parse(x.recordTime) - Date.parse(y.recordTime)).map((r) => [r.id, r])).values()]; // one id once, the newest
}

/** Calls or FIRs of a category with an exact place, measured from the incident, which must have a place. The incident itself is left out. */
export function similarTo(rows: SourceRecord<"calls112" | "cctns">[], incident: Place, category: string | null): Similar[] {
  const scene = sceneOf(incident)!;
  return rows.flatMap(({ id, recordTime, data }) => {
    if (data.latitude === undefined || data.longitude === undefined || ("precision" in data && data.precision !== "exact")) return [];
    if (id === incident.sourceRef || (category && named(data.category) !== category)) return [];
    const p = { latitude: data.latitude, longitude: data.longitude };
    const registered = Date.parse(recordTime);
    const happened = "occurredAt" in data && data.occurredAt ? Date.parse(data.occurredAt) : NaN;
    const timed = !("firNo" in data) || happened <= registered; // an FIR's record time is when it was registered
    return [{ id, at: happened <= registered ? happened : registered, timed, category: named(data.category), mo: data.mo ?? [], distanceM: Math.round(metresBetween(scene, p)), ...p, ...("firNo" in data ? { firNo: data.firNo } : {}) }];
  });
}

/** Everything below comes from the answers alone. */
export function summarise(answers: SourceAnswer[], incident: Place, f: NearbyFilter, now: number): Nearby {
  const scene = sceneOf(incident);
  const accuracyM = incident.place?.accuracyM ?? null;
  const askedM = Math.max(f.radiusM, RINGS_M[2]);
  const records = <K extends SourceId>(source: K) => recordsOf(answers, source);
  // a circle no wider than the place's own error says nothing, and neither does one around a place of unknown error
  const known = (radiusM: number) => !!scene && accuracyM !== null && accuracyM < radiusM;
  const wanted = (d: { category: string; mo?: string[] }) => (!f.category || named(d.category) === f.category) && (!f.mo || !!d.mo?.some((m) => same(m, f.mo!)));
  const far = (p: { latitude: number; longitude: number }) => metresBetween(scene!, p);

  const similar = (rows: SourceRecord<"calls112" | "cctns">[] | null, byMo = true) => rows && similarTo(rows, incident, f.category).filter((x) => !byMo || !f.mo || x.mo.some((m) => same(m, f.mo!)));
  const calls = similar(records("calls112"));
  const firs = similar(records("cctns"));
  const during = (x: { at: number }, from = f.from, to = f.to) => x.at >= from && x.at <= to;
  const count = (rows: Similar[] | null, radiusM: number, from = f.from, to = f.to) => (rows && known(radiusM) ? rows.filter((x) => x.distanceM <= radiusM && during(x, from, to)).length : null);

  const patterns = records("techdatum")?.filter((r) => wanted(r.data) && during({ at: Date.parse(r.recordTime) }));
  const cameras = records("cameras");
  const units = records("units");
  const fresh = units?.filter((u) => now - Date.parse(u.recordTime) <= UNIT_FRESH_MS);
  const within = (rows: { data: { latitude: number; longitude: number } }[] | null | undefined, radiusM: number) => (rows && known(radiusM) ? rows.filter((r) => far(r.data) <= radiusM).length : null);

  const inView = (rows: Similar[] | null) => (rows && known(f.radiusM) ? rows.filter((x) => x.distanceM <= f.radiusM && during(x)) : null);
  const [callsHere, firsHere] = [inView(calls), inView(firs)];
  const stationFirs = records("cctns")?.filter((r) => r.data.precision === "station" && wanted(r.data) && during({ at: Date.parse(r.recordTime) }));
  const tally = (names: string[]) => [...names.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  // the choices offered do not shrink once one of them is picked
  const moRows = [...(inView(similar(records("calls112"), false)) ?? []), ...(inView(similar(records("cctns"), false)) ?? [])];

  return {
    place: { use: !scene ? "NONE" : known(RINGS_M[0]) ? "EXACT" : "ROUGH", accuracyM },
    filter: { ...f, from: new Date(f.from).toISOString(), to: new Date(f.to).toISOString() },
    askedM,
    sources: answers.map(({ source, status, records: rows, rejected, retrievedAt }) => ({
      source, status, retrievedAt, rejected: rejected + rows.filter((r) => "category" in r.data && !isKnownCategory(r.data.category)).length,
    })),
    rings: RINGS_M.map((radiusM) => ({ radiusM, calls: count(calls, radiusM), firs: count(firs, radiusM), hotspots: within(patterns, radiusM), cameras: within(cameras, radiusM), units: within(fresh, radiusM) })),
    periods: PERIOD_DAYS.map((days) => ({ days, calls: count(calls, f.radiusM, f.to - days * DAY), firs: count(firs, f.radiusM, f.to - days * DAY) })),
    stationOnly: stationFirs ? { total: stationFirs.length, stations: tally(stationFirs.map((r) => r.data.stationPath)).map(([stationPath, n]) => ({ stationPath, count: n })) } : null,
    unitsOutOfDate: units && fresh ? units.length - fresh.length : null,
    items: [...(callsHere ?? []).map((x) => ({ kind: "call" as const, x })), ...(firsHere ?? []).map((x) => ({ kind: "fir" as const, x }))]
      .sort((a, b) => a.x.distanceM - b.x.distanceM || b.x.at - a.x.at || a.x.id.localeCompare(b.x.id))
      .slice(0, LISTED)
      .map(({ kind, x }) => ({ kind, id: x.id, ...(x.firNo ? { firNo: x.firNo } : {}), category: x.category, at: new Date(x.at).toISOString(), timeOf: x.timed ? ("event" as const) : ("record" as const), distanceM: x.distanceM, mo: x.mo })),
    itemsTotal: callsHere && firsHere && callsHere.length + firsHere.length,
    mos: tally(moRows.flatMap((x) => [...new Set(x.mo)])).map(([mo, n]) => ({ mo, count: n })),
    repeats: { calls: callsHere && findRepeats(callsHere, f.from, f.to, scene!, f.radiusM), firs: firsHere && findRepeats(firsHere, f.from, f.to, scene!, f.radiusM), festivalsListed: festivalsListed(f.from, f.to) },
  };
}
