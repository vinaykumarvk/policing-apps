// What the score wants to know from each source, and the levels that follow. Only counts and yes/no are kept: nothing here
// names a person, and religion, caste, gender or community never reach it (the source contract drops them).
import { askSources, type SourceAnswer, type SourceConfigs, type SourceStatus } from "@puda/api-integrations";
import type { IncidentData } from "../access";
import { inState, isKnownCategory, named, recordsOf, similarTo, UNIT_FRESH_MS } from "../geo/nearby";
import { DAY, events, findRepeats, fits, metresBetween, PLACE_M, SAME_EVENT_MS } from "../geo/repeats";
import type { Known } from "../understanding/store";
import { VEHICLES } from "../understanding/lexicon";
import { says } from "../understanding/rules";
import { SAFETY_FACTS, type FactName } from "../understanding/vocabulary";
import type { Part, ScoreInputs } from "./score";

export const SIMILAR_M = 2000;
export const SIMILAR_DAYS = 90;
export const NEAR_M = 3000;
export const CAMERAS_M = 500;
export const RECENT_RELEASE_DAYS = 30;
/** More matches than this say nothing about one vehicle. */
const MAX_VEHICLES = 20;

export interface Subject {
  incidentId: string;
  sourceRef: string;
  receivedAt: number;
  place?: IncidentData["place"];
  known: Known;
}
/** The methods and vehicles that calls and records can share, in the sources' own wording. */
const METHODS = ["two on a motorcycle", "helmet kept on"] as const;
export const VEHICLE_TYPES = ["motorcycle", "car", "auto"] as const;
/** Counted for every method, not only for this call's: a fact added later then needs no new answer, and cannot lose one. */
export type ByMethod = Partial<Record<string, number>>;
interface Similar {
  similar: number;
  byMethod: ByMethod;
  fitsPattern: boolean;
  /** some records could not be read: what was found stands, but "none" is not known */
  partial: boolean;
  /** when the latest of them was; an answer kept from before this was recorded has none */
  lastAt?: number | null;
}
export interface Findings {
  calls112: Similar;
  cctns: Similar;
  techdatum: { byMethod: ByMethod; partial: boolean };
  /** by method and by vehicle type */
  offenders: { relevant: ByMethod; released: ByMethod; partial: boolean };
  vehicles: { linked: boolean };
  /** stale: some units have no recent position, so "no unit near" is not known */
  units: { nearestM: number | null; stale: boolean; /** the nearest free ones, at most FREE_LISTED */ free?: { id: string; m: number }[] };
  /** for the cards only: the score does not count them */
  cameras: { total: number; working: number; partial: boolean };
}
export type Asked = keyof Findings;
export interface Answer {
  question: string;
  status: SourceStatus;
  askedAt: number;
  finding: Findings[Asked] | null;
  answeredAt: number | null;
}
export type Answers = Partial<Record<Asked, Answer>>;

/** Facts that still stand, by name. */
export const standing = (k: Known) => new Map<FactName, string>(k.facts.filter((f) => f.status !== "REMOVED").map((f) => [f.name, f.value.trim().toLowerCase()]));

const NO_HELMET = new RegExp(
  // "without helmet", "did not wear a helmet", "no mask or helmet"; "never removed his helmet" is no denial
  "(?:\\b(?:without|no|not|never|nor|neither)|n't)(?:\\s+(?:wearing|wear|wears|wore|worn|have|has|having|had|use|using|put on))?"
  + "(?:\\s+(?:a|any|the|his|her|their|with|masks?|caps?|gloves|face cover|or|nor|and(?=\\s+helmets?\\b(?!\\s+(?:on|kept|worn)))))*\\s+helmets?\\b"
  + "|(?<!never |not |n't )\\b(?:removed|removing|took off)\\s+(?:(?:a|the|his|her|their)\\s+)*helmets?\\b"
  + "|helmetless|helmets?\\s+(?:(?:was|is|were)\\s+)?(?:not (?:worn|on)\\b|off\\b|removed|hanging|(?:in|on)\\s+(?:the|his|her|their|a)\\s+(?!head|face))",
);
const plain = (s: string) => s.trim().toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ");
const wearsHelmet = (text: string) => /helmet/.test(plain(text)) && !NO_HELMET.test(plain(text));
/** Sources write "Motor Cycle", "two-wheeler" and "scooty" for the same thing. The words are those the call is read with. */
export function vehicleKind(v: string): string {
  return VEHICLE_TYPES.find((k) => says(v, `${VEHICLES[k]}|${MORE_VEHICLES[k]}`)) ?? plain(v);
}
const MORE_VEHICLES = { motorcycle: "motor cycle|motor cycles|motorcycles|motorbikes|motor bike|two wheelers|2 wheeler|2 wheelers|scooters", car: "cars|motor car|four wheeler|4 wheeler", auto: "auto rickshaw|auto rickshaws|autorickshaw|autos" };
/** The methods a record's words show, in the wording used here; words we do not know stay as they are. */
export function methodKinds(m: string): string[] {
  const x = plain(m);
  const on = /(?:^| )(?:two|2)(?:(?: (?:masked|unknown|unidentified|young|armed))* (?:men|persons|people|boys|youths|riders|accused|offenders))?(?: (?:riding|came|coming))? on (?!foot\b)((?:[^ ,;.]+ ?){1,5})/.exec(x)?.[1];
  const known = [...(on && vehicleKind(on) === "motorcycle" ? [METHODS[0]] : []), ...(wearsHelmet(x) ? [METHODS[1]] : [])];
  return known.length ? known : [x];
}

/** The methods this call shows, in the wording the sources use. Only what the facts say; otherwise not known. */
export function methods(f: Map<FactName, string>): string[] {
  return [
    ...(f.get("offender_count") === "2" && vehicleKind(f.get("vehicle_type") ?? "") === "motorcycle" ? ["two on a motorcycle"] : []),
    ...(wearsHelmet(f.get("offender_description") ?? "") ? ["helmet kept on"] : []),
  ];
}
export const pointOf = (s: Subject) => (s.place?.latitude !== undefined && s.place.longitude !== undefined && inState({ latitude: s.place.latitude, longitude: s.place.longitude }) ? { latitude: s.place.latitude, longitude: s.place.longitude } : null);
export const categoryOf = (s: Subject) => (s.known.category && s.known.category.category !== "other" ? s.known.category.category : null);

const last4Of = (f: Map<FactName, string>) => /(\d{4})$/.exec(f.get("vehicle_number") ?? "")?.[1];

/** The question for each source that can be asked now. A new answer is needed when its question changes. How exact the place is does not matter to the source: inputsFrom weighs that. */
export function questions(s: Subject): Partial<Record<Asked, string>> {
  const f = standing(s.known);
  const at = pointOf(s);
  const category = categoryOf(s);
  const last4 = last4Of(f);
  const here = JSON.stringify([at, category]);
  return {
    ...(at && category ? { calls112: here, cctns: here, techdatum: here, offenders: here } : {}),
    ...(at ? { units: JSON.stringify([at]), cameras: JSON.stringify([at]) } : {}),
    ...(last4 ? { vehicles: JSON.stringify([last4, f.get("vehicle_colour") ?? null, f.get("vehicle_type") ?? null]) } : {}),
  };
}
/** An answer about the same number still counts while the vehicle's colour or type is asked anew. */
export const stillAbout = (id: Asked, question: string, asked: string | undefined): boolean =>
  asked !== undefined && (question === asked || (id === "vehicles" && JSON.parse(question)[0] === JSON.parse(asked)[0]));

/** Asks the sources whose question has no answer yet. Never throws; a source that fails gives finding null. */
export async function askForScore(cfgs: SourceConfigs, s: Subject, wanted: Asked[], now = Date.now()): Promise<Answers> {
  const q = questions(s);
  const at = pointOf(s);
  const category = categoryOf(s);
  const f = standing(s.known);
  const params = Object.fromEntries(Object.entries({ last4: last4Of(f), colour: f.get("vehicle_colour"), type: f.get("vehicle_type") }).filter(([, v]) => v !== undefined)) as Record<string, string>;
  const ask = (ids: Asked[], radiusM: number) => askSources(cfgs, ids.filter((x) => q[x]), {
    incidentId: s.incidentId, at: new Date(s.receivedAt).toISOString(), category, params, location: at && { ...at, radiusM },
  });
  // cameras in a small circle: a wide answer in the middle of the city would be too long to read
  const answers = (await Promise.all([ask(wanted.filter((x) => x !== "cameras"), NEAR_M), ask(wanted.filter((x) => x === "cameras"), CAMERAS_M)])).flat();
  const since = s.receivedAt - SIMILAR_DAYS * DAY;
  const near = (d: { latitude?: number; longitude?: number }) => !!at && d.latitude !== undefined && d.longitude !== undefined && metresBetween(at, { latitude: d.latitude, longitude: d.longitude }) <= NEAR_M;
  const uses = (mo: string[] | undefined, method: string) => !!mo?.some((m) => methodKinds(m).includes(method));
  const each = (keys: readonly string[], count: (key: string) => number): ByMethod => Object.fromEntries(keys.map((k) => [k, count(k)]));
  const partial = (a: SourceAnswer) => a.rejected > 0 || a.records.some((r) => "category" in r.data && !isKnownCategory(r.data.category));

  const similar = (a: SourceAnswer): Similar => {
    const all = similarTo(recordsOf([a], a.source as "calls112" | "cctns")!, s, category)
      .filter((x) => x.distanceM <= SIMILAR_M && x.at >= since && x.at <= s.receivedAt)
      // other callers about this very crime
      .filter((x) => x.distanceM > PLACE_M || s.receivedAt - x.at > SAME_EVENT_MS);
    return {
      lastAt: all.length ? Math.max(...all.map((x) => x.at)) : null,
      similar: events(all).length, // several callers about one crime are one crime
      byMethod: each(METHODS, (m) => events(all.filter((x) => uses(x.mo, m))).length),
      fitsPattern: findRepeats(all, since, s.receivedAt, at!, SIMILAR_M).found.some((r) => fits(r, s.receivedAt)),
      partial: partial(a),
    };
  };
  const read: { [K in Asked]: (a: SourceAnswer) => Findings[K] } = {
    calls112: similar,
    cctns: similar,
    techdatum: (a) => {
      const here = recordsOf([a], "techdatum")!.filter((r) => named(r.data.category) === category && near(r.data) && Date.parse(r.recordTime) >= since);
      return { byMethod: each(METHODS, (m) => here.filter((r) => uses(r.data.mo, m)).length), partial: partial(a) };
    },
    offenders: (a) => {
      const here = recordsOf([a], "offenders")!.filter(({ data: d }) => d.custody !== "custody" && near(d) && d.categories.some((c) => named(c) === category));
      const recent = here.filter((r) => r.data.releasedOn && Date.parse(r.data.releasedOn) >= s.receivedAt - RECENT_RELEASE_DAYS * DAY);
      const count = (rows: typeof here) => each([...METHODS, ...VEHICLE_TYPES], (k) => rows.filter((r) => uses(r.data.mo, k) || !!r.data.vehicleTypes?.some((v) => vehicleKind(v) === k)).length);
      return { relevant: count(here), released: count(recent), partial: a.rejected > 0 };
    },
    vehicles: (a) => ({ linked: a.records.length <= MAX_VEHICLES && recordsOf([a], "vehicles")!.some((r) => r.data.linkedToCrime) }),
    units: (a) => {
      const all = recordsOf([a], "units")!;
      const fresh = all.filter((u) => now - Date.parse(u.recordTime) <= UNIT_FRESH_MS);
      const free = fresh.filter((u) => u.data.status === "free").map((u) => ({ id: u.id, m: Math.round(metresBetween(at!, u.data)) })).sort((x, y) => x.m - y.m);
      return { nearestM: free[0]?.m ?? null, stale: fresh.length < all.length || a.rejected > 0, free: free.slice(0, FREE_LISTED) };
    },
    cameras: (a) => {
      const here = recordsOf([a], "cameras")!.filter((r) => metresBetween(at!, r.data) <= CAMERAS_M);
      return { total: here.length, working: here.filter((r) => r.data.working).length, partial: a.rejected > 0 };
    },
  };
  return Object.fromEntries(
    answers.map((a) => {
      const id = a.source as Asked;
      const ok = a.status === "ok";
      return [id, { question: q[id]!, status: a.status, askedAt: now, finding: ok ? read[id](a) : null, answeredAt: ok ? now : null }];
    }),
  );
}

/** Patrols move: an older answer says nothing about who is near now. */
export const UNITS_VALID_MS = 10 * 60_000;
export const FREE_LISTED = 20;
const NIGHT = (ms: number) => { const h = new Date(ms + 5.5 * 3_600_000).getUTCHours(); return h >= 22 || h < 5; };

/**
 * What the sources said that still counts for this call: about the place, crime and vehicle as they are known now, and only
 * where the place is exact enough for the distance. null: not known.
 */
export function heard(s: Subject, answers: Answers, now: number): { [K in Asked]: Findings[K] | null } & { silent: Asked[]; unweighed: Asked[] } {
  const q = questions(s);
  const got = <K extends Asked>(id: K): Findings[K] | null => (answers[id] && stillAbout(id, answers[id]!.question, q[id]) ? (answers[id]!.finding as Findings[K] | null) : null);
  const accuracy = s.place?.accuracyM;
  const within = (m: number) => !!pointOf(s) && accuracy !== undefined && accuracy < m;
  const near = <K extends Asked>(id: K, m: number) => (within(m) ? got(id) : null);
  const moved = now - (answers.units?.answeredAt ?? 0) > UNITS_VALID_MS;
  const silent = (Object.keys(q) as Asked[]).filter((x) => got(x) === null || (x === "units" && moved));
  const reach: Partial<Record<Asked, number>> = { calls112: SIMILAR_M, cctns: SIMILAR_M, techdatum: NEAR_M, offenders: NEAR_M, units: NEAR_M, cameras: CAMERAS_M };
  return {
    calls112: near("calls112", SIMILAR_M), cctns: near("cctns", SIMILAR_M), techdatum: near("techdatum", NEAR_M), offenders: near("offenders", NEAR_M), vehicles: got("vehicles"), cameras: near("cameras", CAMERAS_M),
    units: moved ? null : near("units", NEAR_M),
    silent,
    // could not be asked, or their answer cannot be used, because the place or the kind of crime is not known well enough
    unweighed: (Object.keys(reach) as Asked[]).filter((x) => !silent.includes(x) && (!q[x] || !within(reach[x]!))),
  };
}
/** What of this call can be compared with an offender's record. */
export const traitsOf = (f: Map<FactName, string>): string[] => [...methods(f), ...VEHICLE_TYPES.filter((v) => vehicleKind(f.get("vehicle_type") ?? "") === v)];

/** Levels for the rules. null = not known. A source that is missing can leave a level unknown but never "safe". */
export function inputsFrom(s: Subject, answers: Answers, now: number): ScoreInputs {
  const f = standing(s.known);
  const q = questions(s);
  const got = <K extends Asked>(id: K): Findings[K] | null => (answers[id] && stillAbout(id, answers[id]!.question, q[id]) ? (answers[id]!.finding as Findings[K] | null) : null);
  const removed = (...names: FactName[]) => s.known.facts.some((x) => x.status === "REMOVED" && names.includes(x.name));
  const has = (...names: FactName[]) => names.some((n) => f.has(n));
  const accuracy = s.place?.accuracyM;
  const within = (m: number) => !!pointOf(s) && accuracy !== undefined && accuracy < m;

  const { calls112: calls, cctns: firs, techdatum: patterns, offenders, units } = heard(s, answers, now);
  const how = methods(f);
  const traits = traitsOf(f);
  const top = (b: ByMethod | undefined, keys: readonly string[]) => Math.max(0, ...keys.map((k) => b?.[k] ?? 0));
  /** Calls and FIRs may be about the same crimes, so the larger count is used and never the sum. */
  const similar = Math.max(calls?.similar ?? 0, firs?.similar ?? 0);
  const method = Math.max(top(calls?.byMethod, how), top(firs?.byMethod, how));
  const both = !!calls && !!firs && !calls.partial && !firs.partial; // only then does "none" mean none

  const threat = has("attack_in_progress") ? "attack_in_progress"
    : has("weapon_seen", "weapon_used") ? "weapon_seen"
    : has("offender_nearby", "being_followed_now", "offender_threatening") ? "offender_nearby"
    : has("offender_fled_recently") ? "offender_fled_recently"
    : removed("attack_in_progress", "weapon_seen", "weapon_used", "offender_nearby", "being_followed_now", "offender_threatening") ? "none" : null;
  const levels: Record<Part, string | null> = {
    severity: categoryOf(s),
    threat,
    location: similar >= 6 ? "six_or_more_2km" : similar >= 3 ? "three_to_five_2km" : similar >= 1 ? "one_or_two_2km" : both ? "no_similar_90d" : null,
    mo: method >= 2 || top(patterns?.byMethod, how) > 0 ? "repeat_pattern" : method === 1 ? "one_match" : how.length && both && patterns && !patterns.partial ? "none" : null,
    offender: top(offenders?.released, traits) > 0 ? "relevant_recent_release" : top(offenders?.relevant, traits) > 0 ? "relevant_nearby" : offenders && !offenders.partial && traits.length ? "none" : null,
    vehicle: got("vehicles")?.linked ? "linked_to_crime" : has("vehicle_type", "vehicle_colour", "vehicle_number") ? "described" : removed("vehicle_type", "vehicle_number") ? "none" : null,
    time: NIGHT(s.receivedAt) ? "night_or_isolated" : calls?.fitsPattern || firs?.fitsPattern ? "matches_past_pattern" : both ? "ordinary" : null,
    victim: has("victim_vulnerable") ? "vulnerable" : has("victim_alone") ? "lone_adult" : null,
    response: !units ? null : units.nearestM !== null && units.nearestM <= 1000 && within(1000) ? "unit_within_1km" : units.nearestM !== null && units.nearestM <= NEAR_M ? "unit_within_3km" : units.stale ? null : "no_unit_within_3km",
  };

  // What the call taker checked of the three things every call should tell. What only the system read counts nothing, and
  // neither does what nobody knows: confidence must not be high while the threat is unknown.
  const share = (...names: FactName[]) => {
    const about = s.known.facts.filter((x) => names.includes(x.name));
    return about.length ? about.filter((x) => x.status !== "STATED").length / about.length : 0;
  };
  const checked = [s.known.category?.origin === "CALL_TAKER" ? 1 : 0, share(...SAFETY_FACTS, "offender_nearby", "offender_fled_recently"), share("victim_vulnerable", "victim_alone")];
  // always expected; the vehicle register only when a number was given
  const expected: Asked[] = ["calls112", "cctns", "techdatum", "offenders", "units", ...(q.vehicles ? (["vehicles"] as const) : [])];
  const answered = expected.filter((x) => got(x) !== null);
  const oldest = Math.max(0, ...answered.map((x) => now - answers[x]!.answeredAt!));
  return {
    levels,
    safety: SAFETY_FACTS.filter((n) => f.has(n)),
    confidence: {
      call_facts_confirmed: checked.reduce((a, b) => a + b, 0) / checked.length,
      location_precision: !pointOf(s) ? 0 : accuracy === undefined || accuracy > 1000 ? 0.25 : accuracy > 200 ? 0.5 : accuracy > 50 ? 0.75 : 1,
      sources_answered: answered.length / expected.length,
      data_freshness: answered.length === 0 ? 0 : oldest <= 5 * 60_000 ? 1 : oldest <= 60 * 60_000 ? 0.5 : 0,
    },
  };
}
