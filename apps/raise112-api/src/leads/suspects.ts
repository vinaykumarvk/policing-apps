// Offenders on record whose earlier crimes look like this one (FR-07). Fixed rules, no AI. A lead says where to look first,
// never who did it. Name, religion, caste, gender and community are not inputs (AC-07-3): the source contract drops the last
// four, and the name is only passed on.
import { askSources, type SourceConfigs, type SourceData, type SourceRecord, type SourceStatus } from "@puda/api-integrations";
import { named, recordsOf } from "../geo/nearby";
import { dateOf, DAY, metresBetween } from "../geo/repeats";
import { categoryOf, methods, pointOf, standing, VEHICLE_TYPES, type Subject } from "../risk/findings";

export const LEAD_NOTICE = "Investigative lead only. Human verification required.";
const ASKED_M = 10_000;
const LISTED = 10;
export const LEAD_POINTS = { category: 30, method: 25, vehicle: 15, weapon: 10, distance: 10, history: 10 } as const;
export type LeadPart = keyof typeof LEAD_POINTS;
const TRAITS = ["category", "method", "vehicle", "weapon"] as const;
type Trait = (typeof TRAITS)[number];
/** Two matches, one of them the crime type or the method. One alone would list everybody with a record in the area, and many people have a motorcycle and a knife. */
const enough = (matched: readonly Trait[]) => matched.length >= 2 && (matched.includes("category") || matched.includes("method"));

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
  context: { custody: SourceData["offenders"]["custody"]; releasedOn: string | null; daysSinceRelease: number | null; warrants: number };
  recordId: string;
  recordTime: string;
  confidence: number;
}
export interface Leads {
  /** TOO_LITTLE: what is known of the call could not put anyone on the list, so nobody is looked up */
  state: "OK" | "NO_PLACE" | "TOO_LITTLE";
  basis: Record<Trait, string | null>;
  askedM: number;
  source: { status: SourceStatus; rejected: number; retrievedAt: string } | null;
  leads: Lead[];
  /** all that match, listed or not */
  total: number;
  /** would match, but the record has them in custody now, or they were released after the call */
  inCustody: number;
}

const clean = (s: string) => s.trim().toLowerCase();
/** "iron rod" in the call and "rod" in the record are the same weapon. */
const sameWeapon = (a: string, b: string) => a === b || a.split(/\s+/).includes(b) || b.split(/\s+/).includes(a);

type Basis = Leads["basis"] & { methods: string[] };
function basisOf(s: Subject): Basis {
  const f = standing(s.known);
  const how = methods(f);
  return { category: categoryOf(s), methods: how, method: how.join(", ") || null, vehicle: VEHICLE_TYPES.find((v) => f.get("vehicle_type") === v) ?? null, weapon: f.has("weapon_type") ? clean(f.get("weapon_type")!) : null };
}

/** One record against the call. Null when too little matches. */
export function leadFrom(r: SourceRecord<"offenders">, b: Basis, s: Subject): Lead | null {
  const d = r.data;
  const has: Record<Trait, string[]> = { category: d.categories.map(named), method: (d.mo ?? []).map(clean), vehicle: (d.vehicleTypes ?? []).map(clean), weapon: (d.weapons ?? []).map(clean) };
  const match: Record<Trait, string | undefined> = {
    category: has.category.find((x) => x === b.category),
    method: b.methods.filter((m) => has.method.includes(m)).join(", ") || undefined,
    vehicle: has.vehicle.find((x) => x === b.vehicle),
    weapon: b.weapon ? has.weapon.find((x) => sameWeapon(x, b.weapon!)) : undefined,
  };
  const matched = TRAITS.filter((t) => match[t] !== undefined);
  if (!enough(matched)) return null;
  const reasons: Lead["reasons"] = matched.map((part) => ({ part, points: LEAD_POINTS[part], max: LEAD_POINTS[part], value: match[part]! }));

  const at = pointOf(s);
  const accuracy = s.place?.accuracyM;
  // a place that may be a kilometre off says nothing about who lives near
  const distanceM = at && accuracy !== undefined && accuracy < 1000 && d.latitude !== undefined && d.longitude !== undefined ? Math.round(metresBetween(at, { latitude: d.latitude, longitude: d.longitude })) : null;
  const near = distanceM === null ? 0 : distanceM <= 1000 ? 10 : distanceM <= 3000 ? 7 : distanceM <= 5000 ? 4 : 0;
  if (near) reasons.push({ part: "distance", points: near, max: LEAD_POINTS.distance, value: String(distanceM) });
  const cases = (d.cases ?? []).filter((c) => named(c.category) === b.category).reduce((n, c) => n + c.count, 0);
  if (cases > 0) reasons.push({ part: "history", points: cases >= 3 ? 10 : 5, max: LEAD_POINTS.history, value: String(cases) });

  const today = dateOf(s.receivedAt);
  return {
    notice: LEAD_NOTICE, personRef: d.personRef, name: d.name, points: reasons.reduce((n, x) => n + x.points, 0), reasons,
    differs: TRAITS.filter((t) => b[t] && !match[t] && has[t].length).map((part) => ({ part, value: has[part].join(", ") })),
    distanceM,
    context: { custody: d.custody, releasedOn: d.releasedOn ?? null, daysSinceRelease: d.releasedOn ? Math.round((Date.parse(today) - Date.parse(d.releasedOn)) / DAY) : null, warrants: d.warrants ?? 0 },
    recordId: r.id, recordTime: r.recordTime, confidence: r.confidence,
  };
}

export async function findSuspects(cfgs: SourceConfigs, s: Subject): Promise<Leads> {
  const { methods: how, ...basis } = basisOf(s);
  const none = { basis, askedM: ASKED_M, source: null, leads: [], total: 0, inCustody: 0 };
  if (!enough(TRAITS.filter((t) => basis[t]))) return { state: "TOO_LITTLE", ...none };
  const at = pointOf(s);
  if (!at) return { state: "NO_PLACE", ...none };
  const [a] = await askSources(cfgs, ["offenders"], { incidentId: s.incidentId, at: new Date(s.receivedAt).toISOString(), category: basis.category, location: { ...at, radiusM: ASKED_M } });
  const source = { status: a.status, rejected: a.rejected, retrievedAt: a.retrievedAt };
  const all = (recordsOf([a], "offenders") ?? []).flatMap((r) => leadFrom(r, { ...basis, methods: how }, s) ?? []);
  // the reference and not the name breaks a tie: a name can tell someone's religion or caste
  all.sort((x, y) => y.points - x.points || (x.distanceM ?? Infinity) - (y.distanceM ?? Infinity) || (x.personRef < y.personRef ? -1 : 1));
  const people = all.filter((l, i) => all.findIndex((x) => x.personRef === l.personRef) === i); // several records of one person: the best one
  const inside = (l: Lead) => l.context.custody === "custody" || (l.context.daysSinceRelease !== null && l.context.daysSinceRelease < 0);
  const free = people.filter((l) => !inside(l));
  return { state: "OK", basis, askedM: ASKED_M, source, leads: free.slice(0, LISTED), total: free.length, inCustody: people.length - free.length };
}
