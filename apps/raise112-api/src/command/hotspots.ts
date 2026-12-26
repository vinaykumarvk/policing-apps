// Emerging hotspots (FR-HOTSPOT): places where calls or FIRs rise against their own past level. Fixed rules, no AI: the same
// records always give the same places. Calls and FIRs are counted apart, because a call and its FIR are one event.
import { askSources, type SourceConfigs, type SourceRecord, type SourceStatus } from "@puda/api-integrations";
import { isWithinScope } from "@policing-platform/authz";
import { inState, isKnownCategory, named, recordsOf } from "../geo/nearby";
import { atLeast, DAY, metresBetween, PLACE_M, SAME_EVENT_MS } from "../geo/repeats";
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
/** what all happened within half a day is one bad evening, not a rise */
const LEAST_SPAN_MS = DAY / 2;
/** people go on ringing about one event, but not for ever: at a busy place the calls never stop */
const LONGEST_EVENT_MS = 3 * 3_600_000;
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

type Known = { calls: Records | null; firs: Records | null };
type Found = Omit<Hotspot, "roads">[];
/** null for a source that is not known, or whose past is too short. */
export function findHotspots(known: Known, now: number): Found {
  const work = search(known, now);
  for (;;) { const x = work.next(); if (x.done) return x.value; }
}
/** The same in small steps, so that a large area does not hold up the calls of everyone else. */
async function findCalmly(known: Known, now: number): Promise<Found> {
  const work = search(known, now);
  for (;;) {
    const x = work.next();
    if (x.done) return x.value;
    await new Promise((r) => setImmediate(r));
  }
}
/** Calls from one place, each within 15 minutes of the one before, tell of one event. The first stands for all; what it was
 *  is taken from the first who could name it, and how it was done from everyone. */
function merged(all: Event[]): Event[] {
  const out: Event[] = [];
  let open: { first: Event; last: number; n: number }[] = [];
  for (const x of [...all].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))) {
    open = open.filter((o) => x.at - o.last <= SAME_EVENT_MS && x.at - o.first.at <= LONGEST_EVENT_MS);
    const same = open.find((o) => metresBetween(o.first, x) <= PLACE_M);
    if (!same) { open.push({ first: x, last: x.at, n: out.push(x) - 1 }); continue; }
    same.last = x.at;
    const e = out[same.n];
    const more = x.mo.filter((m) => !e.mo.includes(m));
    if (more.length || (e.category === "other" && x.category !== "other")) out[same.n] = { ...e, category: e.category === "other" ? x.category : e.category, mo: [...e.mo, ...more] };
  }
  return out;
}
/** first by kind, so that each kind is counted; where kinds are counted together, callers who name one event differently are joined too */
const eachKindMerged = (all: Event[]) => [...new Set(all.map((e) => e.category))].flatMap((c) => merged(all.filter((e) => e.category === c)));
const STEP = 50;
/** degrees; more than 500 m both ways in this country */
const CELL = 0.006;
const cellOf = (p: Event, dy = 0, dx = 0) => (Math.floor(p.latitude / CELL) + dy) * 1e6 + Math.floor(p.longitude / CELL) + dx;

function* search(known: Known, now: number): Generator<void, Found> {
  const line = now - RECENT_DAYS * DAY;
  const sources = (["calls", "firs"] as const).flatMap((source) => {
    const r = known[source];
    return r && r.pastDays >= LEAST_PAST_DAYS ? [{ source, pastDays: r.pastDays, // several people ring about one event: that is one event, not a rise
      events: eachKindMerged(r.events.filter((e) => e.at <= now && e.at > line - r.pastDays * DAY)) }] : [];
  }).map((s) => {
    const cells = new Map<number, Event[]>();
    for (const e of s.events) { const k = cellOf(e); cells.get(k)?.push(e) ?? cells.set(k, [e]); }
    return { ...s, cells };
  });
  const around = (p: Event) => sources.map((s) => ({ source: s.source, pastDays: s.pastDays, events: [-1, 0, 1].flatMap((dy) => [-1, 0, 1].flatMap((dx) => s.cells.get(cellOf(p, dy, dx)) ?? [])).filter((e) => metresBetween(p, e) <= AREA_M) }));
  const split = (events: Event[]) => ({ recent: events.filter((e) => e.at > line), earlier: events.filter((e) => e.at <= line) });

  // every place of a recent event is tried as the middle of an area
  const middles = new Map(sources.flatMap((s) => s.events.filter((e) => e.at > line).map((e) => [`${e.latitude},${e.longitude}`, e] as const)));
  let tried = 0;
  const places: { middle: Event; here: ReturnType<typeof around>; signals: (Signal & { chance: number })[] }[] = [];
  let step = 0;
  for (const middle of middles.values()) {
    if (++step % STEP === 0) yield;
    const here = around(middle);
    const signals: (Signal & { chance: number })[] = here.flatMap(({ source, pastDays, events }) => {
      const mos = new Set(events.filter((e) => e.at > line).flatMap((e) => e.mo));
      const groups: [HotKind, string | undefined, Event[]][] = [["ALL", undefined, events], ["WOMEN", undefined, events.filter((e) => WOMEN.includes(e.category))], ["SUSPICIOUS", undefined, events.filter((e) => SUSPICIOUS.includes(e.category))], ...[...mos].map((mo): [HotKind, string, Event[]] => ["MO", mo, events.filter((e) => e.mo.includes(mo))])];
      return groups.flatMap(([kind, mo, some]) => {
        const one = merged(some);
        const { recent, earlier } = split(one);
        if (recent.length < LEAST || recent.at(-1)!.at - recent[0].at < LEAST_SPAN_MS) return [];
        tried++;
        // an area drawn around an event always holds that event, so it does not count as a sign
        const own = some.includes(middle) ? 1 : 0;
        const chance = atLeast(recent.length - own, one.length - own, RECENT_DAYS / (RECENT_DAYS + pastDays));
        return [{ source, kind, ...(mo ? { mo } : {}), ...levelOf(recent.length, earlier.length, pastDays), chance }];
      });
    }).filter((x) => x.chance <= ALPHA).sort((a, b) => a.chance - b.chance || b.recent - a.recent || (a.kind < b.kind ? -1 : 1));
    if (signals.length) places.push({ middle, here, signals });
  }
  places.sort((a, b) => a.signals[0].chance - b.signals[0].chance || (a.middle.id < b.middle.id ? -1 : 1));

  const kept: typeof places = [];
  for (const p of places) if (!kept.some((k) => metresBetween(k.middle, p.middle) < 2 * AREA_M)) kept.push(p);
  return kept.slice(0, LISTED).map(({ middle, here, signals }) => {
    const level = (source: "calls" | "firs") => { const s = here.find((x) => x.source === source); if (!s) return null; const { recent, earlier } = split(merged(s.events)); return levelOf(recent.length, earlier.length, s.pastDays); };
    const recent = here.flatMap((s) => split(merged(s.events)).recent.map((e) => ({ ...e, source: s.source })));
    const told = here.flatMap((s) => split(s.events).recent); // every kind that was named, also by a later caller
    const names = [...new Set(recent.map((e) => e.category))];
    const count = (category: string, source: string) => recent.filter((e) => e.category === category && e.source === source).length;
    return {
      latitude: middle.latitude, longitude: middle.longitude, radiusM: AREA_M,
      strength: signals[0].chance <= ALPHA / tried ? "CLEAR" as const : "EARLY" as const, // the more places tried, the more luck finds
      calls: level("calls"), firs: level("firs"), signals: signals.map(({ chance: _c, ...s }) => s),
      categories: names.map((category) => ({ category, calls: count(category, "calls"), firs: count(category, "firs") })).sort((a, b) => b.calls + b.firs - a.calls - a.firs || (a.category < b.category ? -1 : 1)),
      suggest: ["PATROL", "CAMERAS", ...(told.some((e) => BY_VEHICLE.includes(e.category) || e.mo.some((m) => /motorcycle|scooter|bike|\bcar\b|vehicle/i.test(m))) ? ["VEHICLE_CHECK" as const] : [])] as Hotspot["suggest"],
    };
  });
}

export interface Hotspots {
  at: string;
  recentDays: number;
  pastDays: number;
  /** TOO_SHORT: its records do not go back far enough. TOO_MANY: more than can be compared, a smaller area is needed. unplaced: no station or place, so not counted */
  sources: { source: "calls112" | "cctns"; status: SourceStatus | "TOO_SHORT" | "TOO_MANY"; rejected: number; counted: number; unplaced: number; pastDays: number }[];
  hotspots: Hotspot[];
}
const LOOK_BACK_DAYS = 267; // a year in all
const QUIET_DAYS = 7;
const KEEP_MS = 5 * 60_000;
const KEEP_FAILED_MS = 20_000;
const MOST_KEPT = 200;
/** One answer holds 2 MB, so the time is asked in parts, and a part that is still too big in halves: at least this often, or twice for each part. */
const PART_DAYS = 14;
const OLD_PART_DAYS = 89; // looking back, one record is enough
const LEAST_PART_MS = DAY / 4;
const MOST_ASKED = 80;
const MOST_RECORDS = 60_000;
const AT_ONCE = 4;
type Row = SourceRecord<"calls112" | "cctns">;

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
    entry.answer.then((a) => { if (a.sources.some((s) => !["ok", "TOO_SHORT", "TOO_MANY"].includes(s.status))) entry.until = now + KEEP_FAILED_MS; }, () => this.kept.delete(key));
    return entry.answer;
  }

  /** Every record of a source between two times, each once. `enough`: stop at the first record that is what was looked for. */
  private async read(source: "calls112" | "cctns", areas: string[], from: number, to: number, now: number, enough?: (r: Row) => boolean): Promise<{ status: SourceStatus | "TOO_MANY"; rows: Row[]; rejected: number; found: boolean }> {
    const days = (enough ? OLD_PART_DAYS : PART_DAYS) * DAY;
    const parts: { area: string; from: number; to: number }[] = [];
    for (const area of areas) for (let end = to; end > from; end -= days) parts.push({ area, from: Math.max(from, end - days), to: end });
    const most = Math.max(MOST_ASKED, 2 * parts.length); // only parts that were too big lead past it
    const rows = new Map<string, Row>();
    const unread: number[] = [];
    let [status, asked, mine, found, timely]: [SourceStatus | "TOO_MANY", number, number, boolean, boolean] = ["ok", 0, 0, false, true];
    const work = async () => {
      for (let p; status === "ok" && !found && (p = parts.shift()); ) {
        if (++asked > most) return void (status = "TOO_MANY");
        const [a] = await askSources(this.cfgs, [source], { incidentId: "command-centre", at: new Date(now).toISOString(), category: null, location: null, params: { area: p.area, since: new Date(p.from).toISOString(), until: new Date(p.to).toISOString() } });
        if (a.status === "too_big") {
          const middle = (p.from + p.to) / 2;
          if (p.to - p.from < 2 * LEAST_PART_MS) return void (status = "TOO_MANY");
          parts.unshift({ ...p, from: middle }, { ...p, to: middle });
        } else if (a.status !== "ok") return void (status = a.status);
        else {
          unread.push(a.rejected);
          for (const r of (recordsOf([a], source) ?? []) as Row[]) {
            const at = Date.parse(r.recordTime);
            if (at < p.from || at > p.to) timely = false;
            if (!rows.has(r.id) && r.data.stationPath && isWithinScope(r.data.stationPath, areas)) mine++; // what a source sends from elsewhere is no sign of a busy area
            rows.set(r.id, r);
            if (enough?.(r)) found = true;
          }
          if (mine > MOST_RECORDS) return void (status = "TOO_MANY");
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
    // a source that sends the same records for every part also repeats the unreadable ones
    return { status, rows: [...rows.values()], rejected: timely ? unread.reduce((n, x) => n + x, 0) : Math.max(0, ...unread), found };
  }

  private async make(areas: string[], now: number): Promise<Hotspots> {
    const since = now - (RECENT_DAYS + PAST_DAYS) * DAY;
    const known = { calls: null as Records | null, firs: null as Records | null };
    const sources = await Promise.all((["calls112", "cctns"] as const).map(async (source): Promise<Hotspots["sources"][number]> => {
      const got = await this.read(source, areas, since, now, now);
      if (got.status !== "ok") return { source, status: got.status, rejected: 0, counted: 0, unplaced: 0, pastDays: 0 };
      const { rows, rejected } = got;
      // the source was asked for this area only; that it kept to it is checked here
      const mine = rows.filter((r) => r.data.stationPath && isWithinScope(r.data.stationPath, areas));
      const placed = mine.filter(({ data: d }) => d.latitude !== undefined && d.longitude !== undefined && inState({ latitude: d.latitude, longitude: d.longitude }) && !("precision" in d && d.precision !== "exact"));
      const events = placed.map(({ id, recordTime, data }): Event => {
        const written = Date.parse(recordTime);
        const happened = "occurredAt" in data && data.occurredAt ? Date.parse(data.occurredAt) : NaN;
        return { id, at: happened <= written ? happened : written, latitude: data.latitude!, longitude: data.longitude!, category: isKnownCategory(data.category) ? named(data.category) : "other", mo: data.mo ?? [] };
      }).filter((e) => e.at <= now && e.at > since);
      const oldest = mine.reduce((m, x) => Math.min(m, Math.max(since, Date.parse(x.recordTime))), now); // when it was written: an old crime may be reported on the first day of a new system
      let pastDays = Math.max(0, Math.min(PAST_DAYS, Math.floor((now - oldest) / DAY) - RECENT_DAYS));
      // no record from the first days: were they quiet, or do the records only start here? A week without one is quiet;
      // for more, a record from further back tells
      if (pastDays >= PAST_DAYS - QUIET_DAYS) pastDays = PAST_DAYS;
      else if (events.length) {
        const before = await this.read(source, areas, since - LOOK_BACK_DAYS * DAY, since, now, (x) => !!x.data.stationPath && isWithinScope(x.data.stationPath, areas) && Date.parse(x.recordTime) <= since);
        if (before.found) pastDays = PAST_DAYS;
        else if (before.status !== "ok" && before.status !== "TOO_MANY") return { source, status: before.status, rejected: 0, counted: 0, unplaced: 0, pastDays: 0 }; // else a guess would stand as the past
        // TOO_MANY without one of this area proves nothing: the shorter past stands, which makes a rise look smaller, not larger
      }
      known[source === "cctns" ? "firs" : "calls"] = { events, pastDays };
      return { source, status: pastDays < LEAST_PAST_DAYS ? "TOO_SHORT" : "ok", rejected, counted: events.length, unplaced: rows.filter((r) => !r.data.stationPath).length + mine.length - placed.length, pastDays };
    }));
    return { at: new Date(now).toISOString(), recentDays: RECENT_DAYS, pastDays: PAST_DAYS, sources, hotspots: (await findCalmly(known, now)).map((h) => ({ ...h, roads: this.roads?.roadsNear(h) ?? [] })) };
  }
}
