// Repeats by place, hour, weekday, season and listed festival (AC-06-2). A repeat is flagged when at least MIN records fall
// together and chance would rarely do that if they were spread evenly. No AI: the same records always give the same flags.
import { FESTIVALS, FESTIVALS_FROM, FESTIVALS_TO } from "./festivals";

export interface Happening {
  at: number;
  /** false: only the day it was written down is known, so its hour and weekday say nothing about the crime */
  timed?: boolean;
  latitude: number;
  longitude: number;
}
export type RepeatKind = "place" | "hour" | "weekday" | "season" | "festival";
export interface Repeat {
  kind: RepeatKind;
  /** hour: first hour of three (0-23, India time). weekday: 0 = Sunday. season and festival: a key. place: metres from the scene */
  value: string;
  count: number;
  of: number;
  /** how many an even spread would give */
  expected: number;
}
export interface Repeats {
  found: Repeat[];
  /** kinds that could be judged; the others had too short a period or too few records */
  checked: RepeatKind[];
}
type Point = { latitude: number; longitude: number };

export const DAY = 86_400_000;
const IST = 5.5 * 3_600_000;
const MIN = 3;
/** Chance of a false flag for each kind. It is shared among the windows tried, because trying more finds more by luck. */
const ALPHA = 0.01;
export const PLACE_M = 250;
const SEASONS = ["winter", "winter", "summer", "summer", "summer", "monsoon", "monsoon", "monsoon", "monsoon", "autumn", "autumn", "winter"];

export function metresBetween(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.latitude - a.latitude) * rad) / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(((b.longitude - a.longitude) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Chance of k or more out of n when each has chance p. */
export function atLeast(k: number, n: number, p: number): number {
  if (k <= 0 || p >= 1) return 1;
  if (p <= 0 || k > n) return 0;
  let logTerm = n * Math.log1p(-p); // P(0)
  let below = 0;
  for (let i = 0; i < k; i++) {
    below += Math.exp(logTerm);
    logTerm += Math.log((n - i) / (i + 1)) + Math.log(p) - Math.log1p(-p);
  }
  return Math.max(0, 1 - below);
}

const india = (ms: number) => new Date(ms + IST);
export const dateOf = (ms: number) => india(ms).toISOString().slice(0, 10);
const festivalsOn = (date: string) => FESTIVALS.filter((f) => date >= f.from && date <= f.to).map((f) => f.key);

/** False when part of the period has no festival dates listed yet. */
export const festivalsListed = (from: number, to: number): boolean => dateOf(from) >= FESTIVALS_FROM && dateOf(to - 1) <= FESTIVALS_TO;

/** Which groups a moment belongs to, for each kind that is judged by the calendar. */
const GROUPS: Record<"weekday" | "season" | "festival", { minDays: number; of: (ms: number) => string[] }> = {
  weekday: { minDays: 14, of: (ms) => [String(india(ms).getUTCDay())] },
  season: { minDays: 330, of: (ms) => [SEASONS[india(ms).getUTCMonth()]] }, // a shorter period has not seen every season
  festival: { minDays: 14, of: (ms) => festivalsOn(dateOf(ms)) },
};

/** Share of the period that falls in each group: a period with five Fridays and four Mondays expects more on Fridays. */
function shares(from: number, to: number, groupsOf: (ms: number) => string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (let day = Math.floor((from + IST) / DAY) * DAY - IST; day < to; day += DAY) {
    const part = (Math.min(day + DAY, to) - Math.max(day, from)) / (to - from);
    for (const g of groupsOf(day + DAY / 2)) out.set(g, (out.get(g) ?? 0) + part);
  }
  return out;
}

export const SAME_EVENT_MS = 15 * 60_000;
/** Several people ring about one crime: records close in time and place count once. */
export function events<T extends Happening>(all: T[]): T[] {
  const out: T[] = [];
  let open = 0;
  for (const x of [...all].sort((a, b) => a.at - b.at)) {
    while (open < out.length && x.at - out[open].at > SAME_EVENT_MS) open++;
    let again = false;
    for (let i = open; i < out.length && !again; i++) again = metresBetween(out[i], x) <= PLACE_M;
    if (!again) out.push(x);
  }
  return out;
}

export function findRepeats(records: Happening[], from: number, to: number, scene: Point, radiusM: number): Repeats {
  const all = events(records);
  const n = all.length;
  const days = (to - from) / DAY;
  const out: Repeat[] = [];
  const checked: RepeatKind[] = [];
  if (n < MIN) return { found: out, checked };
  const best = (kind: RepeatKind, n: number, tried: { value: string; count: number; share: number }[]) => {
    if (n < MIN || tried.length === 0) return;
    checked.push(kind);
    const found = tried
      .map((x) => ({ ...x, chance: atLeast(x.count, n, x.share) }))
      .filter((x) => x.count >= MIN && x.chance < ALPHA / tried.length)
      .sort((a, b) => a.chance - b.chance || b.count - a.count)[0];
    if (found) out.push({ kind, value: found.value, count: found.count, of: n, expected: Math.round(n * found.share * 10) / 10 });
  };

  if (radiusM >= 2 * PLACE_M) {
    checked.push("place");
    const share = (PLACE_M / radiusM) ** 2;
    // the record in the middle is there by definition, so only its neighbours count as evidence
    // flat metres from the scene: exact enough at this size, and cheap, because every pair is compared
    const M = 111_195;
    const across = M * Math.cos((scene.latitude * Math.PI) / 180);
    const xs = Float64Array.from(all, (p) => (p.longitude - scene.longitude) * across);
    const ys = Float64Array.from(all, (p) => (p.latitude - scene.latitude) * M);
    const around = (i: number) => {
      let c = 0;
      for (let k = 0; k < n; k++) if ((xs[k] - xs[i]) ** 2 + (ys[k] - ys[i]) ** 2 <= PLACE_M ** 2) c++;
      return c;
    };
    const rare = new Map<number, boolean>(); // by count: a crowded spot gives the same count thousands of times
    const isRare = (count: number) => {
      if (!rare.has(count)) rare.set(count, count >= MIN && atLeast(count - 1, n - 1, share) < ALPHA / n);
      return rare.get(count)!;
    };
    const found = all
      .map((c, i) => ({ c, count: around(i) }))
      .filter((x) => isRare(x.count))
      .sort((a, b) => b.count - a.count || metresBetween(scene, a.c) - metresBetween(scene, b.c))[0];
    if (found) out.push({ kind: "place", value: String(Math.round(metresBetween(scene, found.c))), count: found.count, of: n, expected: Math.round((1 + (n - 1) * share) * 10) / 10 });
  }
  const timed = all.filter((x) => x.timed !== false);
  if (days >= 3) {
    const hours = timed.map((x) => india(x.at).getUTCHours());
    best("hour", timed.length, Array.from({ length: 24 }, (_, h) => ({ value: String(h), count: hours.filter((x) => (x - h + 24) % 24 < 3).length, share: 3 / 24 })));
  }
  for (const [kind, g] of Object.entries(GROUPS) as [keyof typeof GROUPS, (typeof GROUPS)["weekday"]][]) {
    if (days < g.minDays) continue;
    const groups = (kind === "weekday" ? timed : all).map((x) => g.of(x.at));
    best(kind, groups.length, [...shares(from, to, g.of)].map(([value, share]) => ({ value, share, count: groups.filter((x) => x.includes(value)).length })));
  }
  return { found: out, checked };
}

/** Whether a moment falls in a repeat found earlier: a call at 20:00 fits "19:00 to 22:00". A spot says nothing about time. */
export function fits(r: Repeat, ms: number): boolean {
  if (r.kind === "place") return false;
  if (r.kind === "hour") return (india(ms).getUTCHours() - Number(r.value) + 24) % 24 < 3;
  return GROUPS[r.kind].of(ms).includes(r.value);
}
