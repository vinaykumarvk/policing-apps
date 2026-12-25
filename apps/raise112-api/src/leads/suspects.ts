// Offenders on record whose earlier crimes look like this one (FR-07). Fixed rules, no AI. A lead says where to look first,
// never who did it. Name, religion, caste, gender and community are not inputs (AC-07-3): the source contract drops the last
// four, and the name is only passed on.
import { createHash } from "node:crypto";
import { askSources, type SourceConfigs, type SourceData, type SourceRecord, type SourceStatus } from "@puda/api-integrations";
import { isKnownCategory, named, recordsOf } from "../geo/nearby";
import { dateOf, DAY, metresBetween } from "../geo/repeats";
import { categoryOf, methodKinds, methods, pointOf, RECENT_RELEASE_DAYS, standing, VEHICLE_TYPES, vehicleKind, type Subject } from "../risk/findings";
import { WEAPONS } from "../understanding/lexicon";
import { says } from "../understanding/rules";
import type { Category } from "../understanding/vocabulary";

export const LEAD_NOTICE = "Investigative lead only. Human verification required.";
const ASKED_M = 10_000;
const LISTED = 10;
/** A place less exact than this says too little about who lives near. */
const ROUGH_M = 3000;
export const LEAD_POINTS = { category: 30, method: 25, vehicle: 15, weapon: 10, distance: 10, history: 10 } as const;
export type LeadPart = keyof typeof LEAD_POINTS;
const TRAITS = ["category", "method", "vehicle", "weapon"] as const;
type Trait = (typeof TRAITS)[number];
/**
 * Two matches, one of them the crime type or the method. One alone would list everybody with a record in the area, and many
 * people have a motorcycle and a knife. "Two on a motorcycle" is known from the vehicle, so the vehicle is not a second match.
 */
function enough(matched: readonly Trait[], how: readonly string[]): boolean {
  const own = matched.filter((x) => x !== "vehicle" || !(matched.includes("method") && how.every((m) => m.includes("motorcycle"))));
  return own.length >= 2 && (own.includes("category") || own.includes("method"));
}

export interface Lead {
  notice: typeof LEAD_NOTICE;
  personRef: string;
  name: string;
  /** how much of the record matches the call, of 100. Not a probability */
  points: number;
  reasons: { part: LeadPart; points: number; max: number; value: string }[];
  /** what the record says differently */
  differs: { part: Trait; value: string }[];
  distanceM: number | null;
  /** background only: it gives no points and puts nobody on the list (AC-07-4) */
  context: { custody: SourceData["offenders"]["custody"]; releasedOn: string | null; /** counted to today */ daysSinceRelease: number | null; warrants: number };
  recordId: string;
  recordTime: string;
  confidence: number;
}
export interface Leads {
  /** TOO_LITTLE: what is known of the call could not put anyone on the list, so nobody is looked up */
  state: "OK" | "NO_PLACE" | "ROUGH" | "TOO_LITTLE";
  about: string;
  basis: Record<Trait, string | null>;
  askedM: number;
  /** rejected: records that could not be read or carry a kind of crime we do not know that may be this one */
  source: { status: SourceStatus; rejected: number; retrievedAt: string } | null;
  leads: Lead[];
  /** all that match, listed or not */
  total: number;
  /** of all of them, released in the last 30 days */
  released: number;
  /** would match, but the record has them in custody now, or they were released after the call */
  inCustody: number;
}

const clean = (s: string) => s.trim().toLowerCase();
/** The kinds of weapon some words name: "country made pistol" is a gun, "iron rod" and "rod" are one kind. Words we do not know stand for themselves. */
function weaponKinds(words: string): string[] {
  const kinds = Object.keys(WEAPONS).filter((k) => k === clean(words) || says(words, WEAPONS[k]));
  return kinds.length ? kinds : [clean(words)];
}
/** Parts of other names sources may use for each kind of crime. */
const OTHER_NAMES: Record<Exclude<Category, "other">, RegExp> = {
  suspicious_person: /suspicious|loiter|prowl|trespass/,
  suspicious_vehicle: /suspicious|abandoned/,
  eve_teasing: /teas|harass|molest|modesty|obscen/,
  stalking: /stalk|harass|following/,
  sexual_harassment: /sexual|harass|molest|modesty|rape|teas|obscen/,
  chain_snatching: /snatch|chain/,
  bodily_offence: /bodily|assault|hurt|attack|injur|stab|beating|affray|fight|riot|attempt.*murder/,
  robbery: /rob|snatch|loot|hold_?up|mugging|extort|dacoit/,
  dacoity: /dacoit|rob|loot/,
  murder: /murder|homicide|kill/,
};
/** A kind of crime we do not know that may be this one, or is only a section of the law: then "no one matches" is not sure. */
const maybeSame = (category: string, own: string | null) =>
  !!own && !isKnownCategory(category) && (/\d|(^|_)(ipc|bns)(_|$)/.test(named(category)) || !!OTHER_NAMES[own as Exclude<Category, "other">]?.test(named(category)));

type Basis = Leads["basis"] & { methods: string[] };
function basisOf(s: Subject): Basis {
  const f = standing(s.known);
  const how = methods(f);
  return { category: categoryOf(s), methods: how, method: how.join(", ") || null, vehicle: VEHICLE_TYPES.find((v) => vehicleKind(f.get("vehicle_type") ?? "") === v) ?? null, weapon: f.has("weapon_type") ? clean(f.get("weapon_type")!) : null };
}

/** A mark of everything a search rests on: when it changes, an earlier answer is about another call. */
export const leadsAbout = (s: Subject): string => createHash("sha256").update(JSON.stringify([basisOf(s), pointOf(s), s.place?.accuracyM ?? null])).digest("hex").slice(0, 16);

type Rec = SourceRecord<"offenders">;
/** Records of one person can disagree. The newest says where they are now; two of the same moment that differ say nothing. */
function custodyOf(records: Rec[]): Rec["data"] {
  const last = Math.max(...records.map((r) => Date.parse(r.recordTime)));
  const [first, ...rest] = records.filter((r) => Date.parse(r.recordTime) === last);
  return { ...first.data, custody: rest.some((r) => r.data.custody !== first.data.custody) ? "unknown" : first.data.custody };
}

/** One record against the call. Null when too little matches. */
function leadFrom(r: Rec, latest: Rec["data"], b: Basis, s: Subject, now: number): Lead | null {
  const d = r.data;
  const has: Record<Trait, string[]> = { category: [...new Set([...d.categories, ...(d.cases ?? []).filter((c) => c.count > 0).map((c) => c.category)].map(named))], method: (d.mo ?? []).flatMap(methodKinds), vehicle: (d.vehicleTypes ?? []).map(vehicleKind), weapon: (d.weapons ?? []).map(clean) };
  const match: Record<Trait, string | undefined> = {
    category: has.category.find((x) => x === b.category),
    method: b.methods.filter((m) => has.method.includes(m)).join(", ") || undefined,
    vehicle: has.vehicle.find((x) => x === b.vehicle),
    weapon: b.weapon ? has.weapon.find((x) => weaponKinds(x).some((k) => weaponKinds(b.weapon!).includes(k))) : undefined,
  };
  const matched = TRAITS.filter((t) => match[t] !== undefined);
  if (!enough(matched, b.methods.filter((m) => has.method.includes(m)))) return null;
  const reasons: Lead["reasons"] = matched.map((part) => ({ part, points: LEAD_POINTS[part], max: LEAD_POINTS[part], value: match[part]! }));

  const at = pointOf(s);
  const accuracy = s.place?.accuracyM;
  // a place that may be a kilometre off says nothing about who lives near
  const distanceM = at && accuracy !== undefined && accuracy < 1000 && d.latitude !== undefined && d.longitude !== undefined ? Math.round(metresBetween(at, { latitude: d.latitude, longitude: d.longitude })) : null;
  const surely = (m: number) => distanceM !== null && distanceM + accuracy! <= m;
  const near = surely(1000) ? 10 : surely(3000) ? 7 : surely(5000) ? 4 : 0;
  if (near) reasons.push({ part: "distance", points: near, max: LEAD_POINTS.distance, value: String(distanceM) });
  const cases = (d.cases ?? []).filter((c) => named(c.category) === b.category).reduce((n, c) => n + c.count, 0);
  if (cases > 0) reasons.push({ part: "history", points: cases >= 3 ? 10 : 5, max: LEAD_POINTS.history, value: String(cases) });

  const releasedOn = latest.releasedOn ?? null;
  return {
    notice: LEAD_NOTICE, personRef: d.personRef, name: d.name, points: reasons.reduce((n, x) => n + x.points, 0), reasons,
    differs: TRAITS.filter((t) => b[t] && !match[t] && has[t].length).map((part) => ({ part, value: has[part].join(", ") })),
    distanceM,
    context: { custody: latest.custody, releasedOn, daysSinceRelease: releasedOn ? Math.round((Date.parse(dateOf(now)) - Date.parse(releasedOn)) / DAY) : null, warrants: latest.warrants ?? 0 },
    recordId: r.id, recordTime: r.recordTime, confidence: r.confidence,
  };
}

export async function findSuspects(cfgs: SourceConfigs, s: Subject, now = Date.now()): Promise<Leads> {
  const { methods: how, ...basis } = basisOf(s);
  const none = { about: leadsAbout(s), basis, askedM: ASKED_M, source: null, leads: [], total: 0, released: 0, inCustody: 0 };
  if (!enough(TRAITS.filter((t) => basis[t]), how)) return { state: "TOO_LITTLE", ...none };
  const at = pointOf(s);
  if (!at) return { state: "NO_PLACE", ...none };
  if (s.place!.accuracyM === undefined || s.place!.accuracyM >= ROUGH_M) return { state: "ROUGH", ...none };
  const [a] = await askSources(cfgs, ["offenders"], { incidentId: s.incidentId, at: new Date(s.receivedAt).toISOString(), category: basis.category, location: { ...at, radiusM: ASKED_M } });
  // a source that takes no notice of the distance asked must not bring in people from elsewhere
  const every = recordsOf([a], "offenders") ?? [];
  const rows = every.filter(({ data: d }) => d.latitude === undefined || d.longitude === undefined || metresBetween(at, { latitude: d.latitude, longitude: d.longitude }) <= ASKED_M);
  const unread = rows.filter((r) => r.data.categories.some((c) => maybeSame(c, basis.category))).length;
  const source = { status: a.status, rejected: a.rejected + unread, retrievedAt: a.retrievedAt };
  const of = new Map<string, Rec[]>();
  for (const r of every) of.get(r.data.personRef)?.push(r) ?? of.set(r.data.personRef, [r]);
  const latest = new Map([...of].map(([ref, records]) => [ref, custodyOf(records)]));
  const all = rows.flatMap((r) => leadFrom(r, latest.get(r.data.personRef)!, { ...basis, methods: how }, s, now) ?? []);
  // the reference and not the name breaks a tie: a name can tell someone's religion or caste
  all.sort((x, y) => y.points - x.points || (x.distanceM ?? Infinity) - (y.distanceM ?? Infinity) || (x.personRef < y.personRef ? -1 : 1));
  const seen = new Set<string>();
  const people = all.filter((l) => !seen.has(l.personRef) && seen.add(l.personRef)); // several records of one person: the best one
  const called = dateOf(s.receivedAt);
  const inside = (l: Lead) => l.context.custody === "custody" || of.get(l.personRef)!.some((r) => (r.data.releasedOn ?? "") > called);
  const free = people.filter((l) => !inside(l));
  return { ...none, state: "OK", source, leads: free.slice(0, LISTED), total: free.length, released: free.filter((l) => l.context.daysSinceRelease !== null && l.context.daysSinceRelease <= RECENT_RELEASE_DAYS).length, inCustody: people.length - free.length };
}
