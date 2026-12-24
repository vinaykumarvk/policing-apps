// What the score wants to know from each source, and the levels that follow. Only counts and yes/no are kept: nothing here
// names a person, and religion, caste, gender or community never reach it (the source contract drops them).
import { askSources, type SourceAnswer, type SourceConfigs, type SourceId, type SourceRecord, type SourceStatus } from "@puda/api-integrations";
import type { IncidentData } from "../access";
import { inState, named, summarise, UNIT_FRESH_MS } from "../geo/nearby";
import { DAY, fits, metresBetween } from "../geo/repeats";
import type { Known } from "../understanding/store";
import { SAFETY_FACTS, type FactName } from "../understanding/vocabulary";
import type { Part, ScoreInputs } from "./score";

const SIMILAR_M = 2000;
const SIMILAR_DAYS = 90;
const NEAR_M = 3000;
const RECENT_RELEASE_DAYS = 30;
/** More matches than this say nothing about one vehicle. */
const MAX_VEHICLES = 20;

export interface Subject {
  incidentId: string;
  sourceRef: string;
  receivedAt: number;
  place?: IncidentData["place"];
  known: Known;
}
interface Similar {
  similar: number | null;
  sameMethod: number | null;
  fitsPattern: boolean;
}
export interface Findings {
  calls112: Similar;
  cctns: Similar;
  techdatum: { patterns: number };
  offenders: { relevant: number; released: number };
  vehicles: { linked: boolean };
  units: { nearestM: number | null };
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
const standing = (k: Known) => new Map<FactName, string>(k.facts.filter((f) => f.status !== "REMOVED").map((f) => [f.name, f.value]));

/** The methods this call shows, in the wording the sources use. Only what the facts say; otherwise not known. */
function methods(f: Map<FactName, string>): string[] {
  return [
    ...(f.get("offender_count") === "2" && f.get("vehicle_type") === "motorcycle" ? ["two on a motorcycle"] : []),
    ...(/helmet/.test(f.get("offender_description") ?? "") ? ["helmet kept on"] : []),
  ];
}
const pointOf = (s: Subject) => (s.place?.latitude !== undefined && s.place.longitude !== undefined && inState({ latitude: s.place.latitude, longitude: s.place.longitude }) ? { latitude: s.place.latitude, longitude: s.place.longitude } : null);
const categoryOf = (s: Subject) => (s.known.category && s.known.category.category !== "other" ? s.known.category.category : null);

/** The question for each source that can be asked now. A new answer is needed when its question changes. */
export function questions(s: Subject): Partial<Record<Asked, string>> {
  const f = standing(s.known);
  const at = pointOf(s);
  const category = categoryOf(s);
  const how = methods(f);
  const vehicle = f.get("vehicle_type") ?? null;
  const last4 = /(\d{4})$/.exec(f.get("vehicle_number") ?? "")?.[1];
  const q = (...x: unknown[]) => JSON.stringify([at, s.place?.accuracyM ?? null, ...x]);
  return {
    ...(at && category ? { calls112: q(category, how), cctns: q(category, how) } : {}),
    ...(at && category && how.length ? { techdatum: q(category, how) } : {}),
    // an offence type alone fits too many people: the method or the vehicle must be known as well
    ...(at && category && (how.length || vehicle) ? { offenders: q(category, how, vehicle) } : {}),
    ...(at ? { units: q() } : {}),
    ...(last4 ? { vehicles: JSON.stringify([last4, f.get("vehicle_colour") ?? null, vehicle]) } : {}),
  };
}

/** Asks the sources whose question has no answer yet. Never throws; a source that fails gives finding null. */
export async function askForScore(cfgs: SourceConfigs, s: Subject, wanted: Asked[], now = Date.now()): Promise<Answers> {
  const q = questions(s);
  const at = pointOf(s);
  const category = categoryOf(s);
  const f = standing(s.known);
  const how = methods(f);
  const vehicle = f.get("vehicle_type");
  const params = Object.fromEntries(Object.entries({ last4: /(\d{4})$/.exec(f.get("vehicle_number") ?? "")?.[1], colour: f.get("vehicle_colour"), type: vehicle }).filter(([, v]) => v !== undefined)) as Record<string, string>;
  const answers = await askSources(cfgs, wanted.filter((x) => q[x]), {
    incidentId: s.incidentId, at: new Date(s.receivedAt).toISOString(), category, params, location: at && { ...at, radiusM: NEAR_M },
  });
  const filter = { radiusM: SIMILAR_M, from: s.receivedAt - SIMILAR_DAYS * DAY, to: s.receivedAt, category, mo: null };
  const similar = (kind: "calls" | "firs"): Similar => {
    const all = summarise(answers, s, filter, now);
    const same = how.map((mo) => summarise(answers, s, { ...filter, mo }, now).rings[1][kind] ?? 0);
    return { similar: all.rings[1][kind], sameMethod: how.length && all.rings[1][kind] !== null ? Math.max(...same) : null, fitsPattern: !!all.repeats[kind]?.found.some((r) => fits(r, s.receivedAt)) };
  };
  const rows = <K extends SourceId>(a: SourceAnswer) => a.records as SourceRecord<K>[];
  const near = (d: { latitude?: number; longitude?: number }) => !!at && d.latitude !== undefined && d.longitude !== undefined && metresBetween(at, { latitude: d.latitude, longitude: d.longitude }) <= NEAR_M;
  const sameMethod = (mo?: string[]) => !!mo?.some((m) => how.includes(m.trim().toLowerCase()));

  const read: { [K in Asked]: (a: SourceAnswer) => Findings[K] } = {
    calls112: () => similar("calls"),
    cctns: () => similar("firs"),
    techdatum: (a) => ({ patterns: rows<"techdatum">(a).filter((r) => named(r.data.category) === category && sameMethod(r.data.mo) && near(r.data)).length }),
    offenders: (a) => {
      const relevant = rows<"offenders">(a).filter(({ data: d }) => d.custody !== "custody" && near(d) && d.categories.some((c) => named(c) === category) && (sameMethod(d.mo) || (!!vehicle && !!d.vehicleTypes?.includes(vehicle))));
      const since = s.receivedAt - RECENT_RELEASE_DAYS * DAY;
      return { relevant: relevant.length, released: relevant.filter((r) => r.data.releasedOn && Date.parse(r.data.releasedOn) >= since).length };
    },
    vehicles: (a) => ({ linked: a.records.length <= MAX_VEHICLES && rows<"vehicles">(a).some((r) => r.data.linkedToCrime) }),
    units: (a) => {
      const m = rows<"units">(a).filter((u) => u.data.status === "free" && now - Date.parse(u.recordTime) <= UNIT_FRESH_MS).map((u) => Math.round(metresBetween(at!, u.data)));
      return { nearestM: m.length ? Math.min(...m) : null };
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

const NIGHT = (ms: number) => { const h = new Date(ms + 5.5 * 3_600_000).getUTCHours(); return h >= 22 || h < 5; };

/** Levels for the rules. null = not known. A source that is missing can leave a level unknown but never "safe". */
export function inputsFrom(s: Subject, answers: Answers, now: number): ScoreInputs {
  const f = standing(s.known);
  const q = questions(s);
  const got = <K extends Asked>(id: K): Findings[K] | null => (q[id] && answers[id]?.question === q[id] ? (answers[id]!.finding as Findings[K] | null) : null);
  const removed = (...names: FactName[]) => s.known.facts.some((x) => x.status === "REMOVED" && names.includes(x.name));
  const has = (...names: FactName[]) => names.some((n) => f.has(n));
  const accuracy = s.place?.accuracyM;
  const within = (m: number) => !!pointOf(s) && accuracy !== undefined && accuracy < m;

  const [calls, firs, patterns, offenders, units] = [got("calls112"), got("cctns"), got("techdatum"), got("offenders"), got("units")];
  /** Calls and FIRs may be about the same crimes, so the larger count is used and never the sum. */
  const most = (a: number | null | undefined, b: number | null | undefined) => ({ n: Math.max(a ?? 0, b ?? 0), all: typeof a === "number" && typeof b === "number" });
  const similar = most(calls?.similar, firs?.similar);
  const method = most(calls?.sameMethod, firs?.sameMethod);

  const threat = has("attack_in_progress") ? "attack_in_progress"
    : has("weapon_seen", "weapon_used") ? "weapon_seen"
    : has("offender_nearby", "being_followed_now", "offender_threatening") ? "offender_nearby"
    : has("offender_fled_recently") ? "offender_fled_recently"
    : removed("attack_in_progress", "weapon_seen", "weapon_used", "offender_nearby", "being_followed_now", "offender_threatening") ? "none" : null;
  const levels: Record<Part, string | null> = {
    severity: categoryOf(s),
    threat,
    location: similar.n >= 6 ? "six_or_more_2km" : similar.n >= 3 ? "three_to_five_2km" : similar.n >= 1 ? "one_or_two_2km" : similar.all ? "no_similar_90d" : null,
    mo: method.n >= 2 || (patterns?.patterns ?? 0) > 0 ? "repeat_pattern" : method.n === 1 ? "one_match" : method.all && patterns ? "none" : null,
    offender: !offenders ? null : offenders.released > 0 ? "relevant_recent_release" : offenders.relevant > 0 ? "relevant_nearby" : "none",
    vehicle: got("vehicles")?.linked ? "linked_to_crime" : has("vehicle_type", "vehicle_colour", "vehicle_number") ? "described" : removed("vehicle_type", "vehicle_number") ? "none" : null,
    time: NIGHT(s.receivedAt) ? "night_or_isolated" : calls?.fitsPattern || firs?.fitsPattern ? "matches_past_pattern" : "ordinary",
    victim: has("victim_vulnerable") ? "vulnerable" : has("victim_alone") ? "lone_adult" : null,
    response: !units || !within(NEAR_M) ? null : units.nearestM !== null && units.nearestM <= 1000 && within(1000) ? "unit_within_1km" : units.nearestM !== null && units.nearestM <= NEAR_M ? "unit_within_3km" : "no_unit_within_3km",
  };

  const checked: number[] = [
    // what only the system read counts nothing here: confidence is never high until a call taker has checked something
    s.known.category?.origin === "CALL_TAKER" ? 1 : 0,
    ...s.known.facts.map((x): number => (x.status === "STATED" ? 0 : 1)),
  ];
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
