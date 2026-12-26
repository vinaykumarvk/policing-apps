// Emerging hotspots (FR-HOTSPOT): places where calls or FIRs rise against their own past level. Fixed rules, no AI: the same
// records always give the same places. Calls and FIRs are counted apart, because a call and its FIR are one event.
import { askSources, type SourceConfigs, type SourceRecord, type SourceStatus } from "@puda/api-integrations";
import { isWithinScope } from "@policing-platform/authz";
import { inState, isKnownCategory, named, recordsOf } from "../geo/nearby";
import { atLeast, DAY, metresBetween } from "../geo/repeats";
import type { RoadMap } from "../routing/roads";

export const RECENT_DAYS = 14;
export const PAST_DAYS = 84;
export const AREA_M = 500;
/** a shorter past is no level to compare with */
const LEAST_PAST_DAYS = 28;
const LEAST = 3;
/** AC-HOT-2: below this earlier count a percentage says nothing */
export const LEAST_FOR_PERCENT = 3;
const ALPHA = 0.01;
const LISTED = 20;
const WOMEN = ["eve_teasing", "stalking", "sexual_harassment"];
const SUSPICIOUS = ["suspicious_person", "suspicious_vehicle"];
const BY_VEHICLE = ["chain_snatching", "robbery", "dacoity", "suspicious_vehicle"];

export interface Event { id: string; at: number; latitude: number; longitude: number; category: string; mo: string[] }
export interface Level {
  recent: number;
  earlier: number;
  /** what the earlier count makes in 14 days */
  usual: number;
  /** null: the earlier count is below 3 */
  percent: number | null;
}
export type HotKind = "ALL" | "WOMEN" | "SUSPICIOUS" | "MO";
export interface Signal extends Level { source: "calls" | "firs"; kind: HotKind; mo?: string }
export interface Hotspot {
  latitude: number;
  longitude: number;
  radiusM: number;
  roads: string[];
  /** CLEAR: chance would hardly do this anywhere in the area looked at. EARLY: it can still be chance */
  strength: "CLEAR" | "EARLY";
  calls: Level | null;
  firs: Level | null;
  /** what rose, the clearest first */
  signals: Signal[];
  /** of the last 14 days */
  categories: { category: string; calls: number; firs: number }[];
  suggest: ("PATROL" | "CAMERAS" | "VEHICLE_CHECK")[];
}
export interface Records { events: Event[]; /** how far back they go before the last 14 days */ pastDays: number }

export function levelOf(recent: number, earlier: number, pastDays: number): Level {
  const usual = (earlier * RECENT_DAYS) / pastDays;
  return { recent, earlier, usual: Math.round(usual * 10) / 10, percent: earlier < LEAST_FOR_PERCENT ? null : Math.round((recent / usual - 1) * 100) };
}

/** null for a source that is not known, or whose past is too short. */
export function findHotspots(known: { calls: Records | null; firs: Records | null }, now: number): Omit<Hotspot, "roads">[] {
  const line = now - RECENT_DAYS * DAY;
  const sources = (["calls", "firs"] as const).flatMap((source) => {
    const r = known[source];
    return r && r.pastDays >= LEAST_PAST_DAYS ? [{ source, pastDays: r.pastDays, events: r.events.filter((e) => e.at <= now && e.at > line - r.pastDays * DAY) }] : [];
  });
  const around = (p: Event) => sources.map((s) => ({ ...s, events: s.events.filter((e) => Math.abs(e.latitude - p.latitude) < 0.006 && metresBetween(p, e) <= AREA_M) }));
  const split = (events: Event[]) => ({ recent: events.filter((e) => e.at > line), earlier: events.filter((e) => e.at <= line) });

  // every place of a recent event is tried as the middle of an area
  const middles = new Map(sources.flatMap((s) => s.events.filter((e) => e.at > line).map((e) => [`${e.latitude},${e.longitude}`, e] as const)));
  let tried = 0;
  const places = [...middles.values()].map((middle) => {
    const here = around(middle);
    const signals = here.flatMap(({ source, pastDays, events }) => {
      const mos = new Set(events.filter((e) => e.at > line).flatMap((e) => e.mo));
      const groups: [HotKind, string | undefined, Event[]][] = [["ALL", undefined, events], ["WOMEN", undefined, events.filter((e) => WOMEN.includes(e.category))], ["SUSPICIOUS", undefined, events.filter((e) => SUSPICIOUS.includes(e.category))], ...[...mos].map((mo): [HotKind, string, Event[]] => ["MO", mo, events.filter((e) => e.mo.includes(mo))])];
      return groups.flatMap(([kind, mo, some]) => {
        const { recent, earlier } = split(some);
        if (recent.length < LEAST) return [];
        tried++;
        // an area drawn around an event always holds that event, so it does not count as a sign
        const own = some.includes(middle) ? 1 : 0;
        const chance = atLeast(recent.length - own, some.length - own, RECENT_DAYS / (RECENT_DAYS + pastDays));
        return [{ source, kind, ...(mo ? { mo } : {}), ...levelOf(recent.length, earlier.length, pastDays), chance }];
      });
    }).filter((x) => x.chance <= ALPHA).sort((a, b) => a.chance - b.chance || b.recent - a.recent || (a.kind < b.kind ? -1 : 1));
    return { middle, here, signals };
  }).filter((x) => x.signals.length);
  places.sort((a, b) => a.signals[0].chance - b.signals[0].chance || (a.middle.id < b.middle.id ? -1 : 1));

  const kept: typeof places = [];
  for (const p of places) if (!kept.some((k) => metresBetween(k.middle, p.middle) < 2 * AREA_M)) kept.push(p);
  return kept.slice(0, LISTED).map(({ middle, here, signals }) => {
    const level = (source: "calls" | "firs") => { const s = here.find((x) => x.source === source); if (!s) return null; const { recent, earlier } = split(s.events); return levelOf(recent.length, earlier.length, s.pastDays); };
    const recent = here.flatMap((s) => split(s.events).recent.map((e) => ({ ...e, source: s.source })));
    const names = [...new Set(recent.map((e) => e.category))];
    const count = (category: string, source: string) => recent.filter((e) => e.category === category && e.source === source).length;
    return {
      latitude: middle.latitude, longitude: middle.longitude, radiusM: AREA_M,
      strength: signals[0].chance <= ALPHA / tried ? "CLEAR" as const : "EARLY" as const, // the more places tried, the more luck finds
      calls: level("calls"), firs: level("firs"), signals: signals.map(({ chance: _c, ...s }) => s),
      categories: names.map((category) => ({ category, calls: count(category, "calls"), firs: count(category, "firs") })).sort((a, b) => b.calls + b.firs - a.calls - a.firs || (a.category < b.category ? -1 : 1)),
      suggest: ["PATROL", "CAMERAS", ...(recent.some((e) => BY_VEHICLE.includes(e.category) || e.mo.some((m) => /motorcycle|scooter|bike|\bcar\b|vehicle/i.test(m))) ? ["VEHICLE_CHECK" as const] : [])] as Hotspot["suggest"],
    };
  });
}

export interface Hotspots {
  at: string;
  recentDays: number;
  pastDays: number;
  /** TOO_SHORT: its records do not go back far enough. outside: no station or place, so not counted */
  sources: { source: "calls112" | "cctns"; status: SourceStatus | "TOO_SHORT"; rejected: number; counted: number; unplaced: number; pastDays: number }[];
  hotspots: Hotspot[];
}
const LOOK_BACK_DAYS = 365;
const QUIET_DAYS = 7;
const KEEP_MS = 5 * 60_000;
const KEEP_FAILED_MS = 20_000;
const MOST_KEPT = 200;

export class HotspotFinder {
  private readonly kept = new Map<string, { until: number; answer: Promise<Hotspots> }>();
  constructor(private readonly cfgs: SourceConfigs, private readonly roads: RoadMap | null) {}

  /** `areas`: the caller's posting, or a part of it. The answer is kept for five minutes: two weeks of records hardly change in that time. */
  find(areas: readonly string[], now = Date.now()): Promise<Hotspots> {
    const top = areas.filter((a) => !areas.some((b) => b !== a && isWithinScope(a, [b])));
    const key = [...new Set(top)].sort().join("\n");
    const old = this.kept.get(key);
    if (old && old.until > now) return old.answer;
    const entry = { until: now + KEEP_MS, answer: this.make([...new Set(top)], now) };
    if (this.kept.size >= MOST_KEPT) this.kept.delete(this.kept.keys().next().value!);
    this.kept.set(key, entry);
    entry.answer.then((a) => { if (a.sources.some((s) => s.status !== "ok" && s.status !== "TOO_SHORT")) entry.until = now + KEEP_FAILED_MS; }, () => this.kept.delete(key));
    return entry.answer;
  }

  private async make(areas: string[], now: number): Promise<Hotspots> {
    const since = now - (RECENT_DAYS + PAST_DAYS) * DAY;
    const ask = (ids: ("calls112" | "cctns")[], from: number) => Promise.all(areas.map((area) => askSources(this.cfgs, ids, { incidentId: "command-centre", at: new Date(now).toISOString(), category: null, location: null, params: { area, since: new Date(from).toISOString() } })));
    const asked = await ask(["calls112", "cctns"], since);
    const known = { calls: null as Records | null, firs: null as Records | null };
    const sources = await Promise.all((["calls112", "cctns"] as const).map(async (source): Promise<Hotspots["sources"][number]> => {
      const answers = asked.map((a) => a.find((x) => x.source === source)!);
      const bad = answers.find((a) => a.status !== "ok");
      if (bad) return { source, status: bad.status, rejected: 0, counted: 0, unplaced: 0, pastDays: 0 };
      const rows = [...new Map(answers.flatMap((a) => (recordsOf([a], source) ?? []) as SourceRecord<"calls112" | "cctns">[]).map((r) => [r.id, r])).values()];
      // the source was asked for this area only; that it kept to it is checked here
      const mine = rows.filter((r) => r.data.stationPath && isWithinScope(r.data.stationPath, areas));
      const placed = mine.filter(({ data: d }) => d.latitude !== undefined && d.longitude !== undefined && inState({ latitude: d.latitude, longitude: d.longitude }) && !("precision" in d && d.precision !== "exact"));
      const events = placed.map(({ id, recordTime, data }): Event => {
        const written = Date.parse(recordTime);
        const happened = "occurredAt" in data && data.occurredAt ? Date.parse(data.occurredAt) : NaN;
        return { id, at: happened <= written ? happened : written, latitude: data.latitude!, longitude: data.longitude!, category: isKnownCategory(data.category) ? named(data.category) : "other", mo: data.mo ?? [] };
      }).filter((e) => e.at <= now && e.at > since);
      const oldest = events.reduce((m, e) => Math.min(m, e.at), now);
      let pastDays = Math.max(0, Math.min(PAST_DAYS, Math.floor((now - oldest) / DAY) - RECENT_DAYS));
      // no record from the first days: were they quiet, or do the records only start here? A week without one is quiet;
      // for more, a record from further back tells
      if (pastDays >= PAST_DAYS - QUIET_DAYS) pastDays = PAST_DAYS;
      else if (events.length) {
        const before = (await ask([source], now - LOOK_BACK_DAYS * DAY)).flatMap((a) => (recordsOf(a, source) ?? []) as SourceRecord<"calls112" | "cctns">[]);
        if (before.some((r) => r.data.stationPath && isWithinScope(r.data.stationPath, areas) && Date.parse(r.recordTime) <= since)) pastDays = PAST_DAYS;
      }
      known[source === "cctns" ? "firs" : "calls"] = { events, pastDays };
      return { source, status: pastDays < LEAST_PAST_DAYS ? "TOO_SHORT" : "ok", rejected: answers.reduce((n, a) => n + a.rejected, 0), counted: events.length, unplaced: rows.filter((r) => !r.data.stationPath).length + mine.length - placed.length, pastDays };
    }));
    return { at: new Date(now).toISOString(), recentDays: RECENT_DAYS, pastDays: PAST_DAYS, sources, hotspots: findHotspots(known, now).map((h) => ({ ...h, roads: this.roads?.roadsNear(h) ?? [] })) };
  }
}
