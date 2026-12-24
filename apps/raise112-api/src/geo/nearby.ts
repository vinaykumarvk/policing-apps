// What happened near an incident, from the source systems' own records (FR-05, FR-06). Counts only: no person is named.
// null always means "not known" (a source did not answer, or the place is too vague). It is never shown as zero.
import { askSources, type SourceAnswer, type SourceConfigs, type SourceId, type SourceRecord, type SourceStatus } from "@puda/api-integrations";
import type { IncidentData } from "../access";
import { DAY, festivalsListed, findRepeats, metresBetween, type Repeat } from "./repeats";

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
type Counted = "calls" | "firs" | "hotspots" | "cameras" | "units";
export interface Nearby {
  place: { use: "EXACT" | "ROUGH" | "NONE"; accuracyM: number | null };
  filter: { radiusM: number; from: string; to: string; category: string | null; mo: string | null };
  /** rejected: records the source sent that could not be read, so its counts may be too low */
  sources: { source: SourceId; status: SourceStatus; rejected: number; retrievedAt: string }[];
  rings: ({ radiusM: number } & Record<Counted, number | null>)[];
  periods: { days: number; calls: number | null; firs: number | null }[];
  /** FIRs whose place is only the police station's: counted here and nowhere else (AC-05-3) */
  stationOnly: { total: number; stations: { stationPath: string; count: number }[] } | null;
  unitsOutOfDate: number | null;
  /** nearest first. A call and the FIR made from it may both be here: the sources do not say which belong together */
  items: { kind: "call" | "fir"; id: string; firNo?: string; category: string; at: string; distanceM: number; mo: string[] }[];
  mos: { mo: string; count: number }[];
  /** worked out for each source by itself, so that a call and its FIR are not counted as two */
  repeats: { calls: Repeat[] | null; firs: Repeat[] | null; festivalsListed: boolean };
}

type Similar = { id: string; at: number; category: string; mo: string[]; distanceM: number; latitude: number; longitude: number; firNo?: string };
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export async function findNearby(cfgs: SourceConfigs, incident: { incidentId: string; sourceRef?: string; place?: IncidentData["place"] }, f: NearbyFilter, now = Date.now()): Promise<Nearby> {
  const { place } = incident;
  const scene = place?.latitude !== undefined && place.longitude !== undefined ? { latitude: place.latitude, longitude: place.longitude } : null;
  const accuracyM = place?.accuracyM ?? null;
  const answers = scene
    ? await askSources(cfgs, ASKED, {
        incidentId: incident.incidentId, at: new Date(f.to).toISOString(), category: f.category,
        location: { ...scene, radiusM: Math.max(f.radiusM, RINGS_M[2]) },
      })
    : [];
  const records = <K extends SourceId>(source: K): SourceRecord<K>[] | null => {
    const a = answers.find((x) => x.source === source) as SourceAnswer<K> | undefined;
    return a?.status === "ok" ? a.records : null;
  };
  // a circle no wider than the place's own error says nothing
  const known = (radiusM: number) => !!scene && (accuracyM ?? 0) < radiusM;
  const wanted = (d: { category: string; mo?: string[] }) => (!f.category || d.category === f.category) && (!f.mo || !!d.mo?.some((m) => same(m, f.mo!)));
  const far = (p: { latitude: number; longitude: number }) => metresBetween(scene!, p);

  const similar = (rows: SourceRecord<"calls112" | "cctns">[] | null, byMo = true): Similar[] | null =>
    rows?.flatMap(({ id, recordTime, data }) => {
      if (data.latitude === undefined || data.longitude === undefined || ("precision" in data && data.precision !== "exact")) return [];
      if (id === incident.sourceRef || (byMo ? !wanted(data) : f.category && data.category !== f.category)) return [];
      const p = { latitude: data.latitude, longitude: data.longitude };
      return [{ id, at: Date.parse(recordTime), category: data.category, mo: data.mo ?? [], distanceM: Math.round(far(p)), ...p, ...("firNo" in data ? { firNo: data.firNo } : {}) }];
    }) ?? null;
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
    sources: answers.map(({ source, status, rejected, retrievedAt }) => ({ source, status, rejected, retrievedAt })),
    rings: RINGS_M.map((radiusM) => ({ radiusM, calls: count(calls, radiusM), firs: count(firs, radiusM), hotspots: within(patterns, radiusM), cameras: within(cameras, radiusM), units: within(fresh, radiusM) })),
    periods: PERIOD_DAYS.map((days) => ({ days, calls: count(calls, f.radiusM, f.to - days * DAY), firs: count(firs, f.radiusM, f.to - days * DAY) })),
    stationOnly: stationFirs ? { total: stationFirs.length, stations: tally(stationFirs.map((r) => r.data.stationPath)).map(([stationPath, n]) => ({ stationPath, count: n })) } : null,
    unitsOutOfDate: units && fresh ? units.length - fresh.length : null,
    items: [...(callsHere ?? []).map((x) => ({ kind: "call" as const, x })), ...(firsHere ?? []).map((x) => ({ kind: "fir" as const, x }))]
      .sort((a, b) => a.x.distanceM - b.x.distanceM || b.x.at - a.x.at || a.x.id.localeCompare(b.x.id))
      .slice(0, LISTED)
      .map(({ kind, x }) => ({ kind, id: x.id, ...(x.firNo ? { firNo: x.firNo } : {}), category: x.category, at: new Date(x.at).toISOString(), distanceM: x.distanceM, mo: x.mo })),
    mos: tally(moRows.flatMap((x) => [...new Set(x.mo)])).map(([mo, n]) => ({ mo, count: n })),
    repeats: { calls: callsHere && findRepeats(callsHere, f.from, f.to, scene!, f.radiusM), firs: firsHere && findRepeats(firsHere, f.from, f.to, scene!, f.radiusM), festivalsListed: festivalsListed(f.from, f.to) },
  };
}
