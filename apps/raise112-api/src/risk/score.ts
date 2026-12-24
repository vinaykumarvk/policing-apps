// The risk score: fixed rules, no AI. The same inputs and rule version always give the same answer (AC-RISK-7).
import { SAFETY_FACTS } from "../understanding/vocabulary";

export const BANDS = ["GREEN", "YELLOW", "ORANGE", "RED"] as const;
export type Band = (typeof BANDS)[number];
export const PARTS = ["severity", "threat", "location", "mo", "offender", "vehicle", "time", "victim", "response"] as const;
export type Part = (typeof PARTS)[number];
type ConfidencePart = "call_facts_confirmed" | "location_precision" | "sources_answered" | "data_freshness";
export type ConfidenceBand = "LOW" | "MEDIUM" | "HIGH";

export interface Rules {
  /** lowest score of each colour */
  bands: Record<Band, number>;
  weights: Record<Part, number>;
  levels: Record<Part, Record<string, number>>;
  floors: { id: string; band: Band; any: string[] }[];
  confidence: { bands: Record<ConfidenceBand, number>; parts: Record<ConfidencePart, number> };
}
export interface ScoreInputs {
  /** null: not known. It gives no points, is listed as not known, and lowers confidence */
  levels: Record<Part, string | null>;
  /** the safety facts standing on the incident */
  safety: string[];
  /** each 0 to 1 */
  confidence: Record<ConfidencePart, number>;
}
export interface ScoreResult {
  score: number;
  band: Band;
  /** the points alone, before a safety rule */
  sum: number;
  parts: { part: Part; level: string | null; points: number; max: number }[];
  /** the safety rule that raised the colour or would hold it there, with the facts behind it */
  floor: { id: string; band: Band; facts: string[]; raised: boolean } | null;
  confidence: number;
  confidenceBand: ConfidenceBand;
}

export const rankOf = (b: Band): number => BANDS.indexOf(b) + 1;
const highest = <K extends string>(starts: Record<K, number>, n: number): K => (Object.entries(starts) as [K, number][]).filter(([, from]) => n >= from).sort((a, b) => b[1] - a[1])[0][0];
/** Halves go up, so rounding never lowers a risk. The first step removes binary dust such as 17.499999. */
const whole = (n: number) => Math.round(Math.round(n * 1e6) / 1e6);

export function scoreOf(rules: Rules, i: ScoreInputs): ScoreResult {
  const parts = PARTS.map((part) => {
    const level = i.levels[part];
    if (level !== null && !Object.hasOwn(rules.levels[part], level)) throw new Error(`no such level: ${part}.${level}`);
    const points = level === null ? 0 : rules.weights[part] * rules.levels[part][level];
    return { part, level, points: Math.round(points * 10) / 10, max: rules.weights[part] };
  });
  const sum = whole(PARTS.reduce((n, p) => n + (i.levels[p] === null ? 0 : rules.weights[p] * rules.levels[p][i.levels[p]!]), 0));
  const floors = rules.floors
    .map((f) => ({ id: f.id, band: f.band, facts: f.any.filter((x) => i.safety.includes(x)) }))
    .filter((f) => f.facts.length > 0)
    .sort((a, b) => rankOf(b.band) - rankOf(a.band));
  const score = Math.max(sum, floors[0] ? rules.bands[floors[0].band] : 0);
  const c = rules.confidence;
  // while nobody knows whether there is a threat, confidence is never high, however many sources answered
  const limit = i.levels.threat === null ? c.bands.HIGH - 1 : 100;
  const confidence = Math.min(limit, whole((Object.keys(c.parts) as ConfidencePart[]).reduce((n, p) => n + c.parts[p] * Math.min(1, Math.max(0, i.confidence[p])), 0)));
  return {
    score, band: highest(rules.bands, score), sum, parts,
    floor: floors[0] ? { ...floors[0], raised: score > sum } : null,
    confidence, confidenceBand: highest(c.bands, confidence),
  };
}

export interface RuleChange {
  weights: Record<Part, number>;
  bands: { YELLOW: number; ORANGE: number; RED: number };
}
/** What an administrator may change (AC-RISK-6). The safety rules and level values are not open to change here. */
export function changeRules(old: Rules, c: RuleChange): Rules | "WEIGHTS_NOT_100" | "BANDS_OUT_OF_ORDER" {
  if (PARTS.some((p) => !Number.isInteger(c.weights[p]) || c.weights[p] < 0) || PARTS.reduce((n, p) => n + c.weights[p], 0) !== 100) return "WEIGHTS_NOT_100";
  const { YELLOW, ORANGE, RED } = c.bands;
  if (![YELLOW, ORANGE, RED].every(Number.isInteger) || !(YELLOW > 0 && ORANGE > YELLOW && RED > ORANGE && RED <= 100)) return "BANDS_OUT_OF_ORDER";
  return { ...old, weights: Object.fromEntries(PARTS.map((p) => [p, c.weights[p]])) as Rules["weights"], bands: { GREEN: 0, YELLOW, ORANGE, RED } };
}

/** While danger to life is reported nobody sets a lower colour: the wrong fact has to be corrected first. */
export const mayNotLower = (floor: ScoreResult["floor"], to: Band | null): boolean => floor?.band === "RED" && to !== null && to !== "RED";

export interface OverrideFacts {
  band: Band | null;
  calculatedBand: Band;
  safetyFacts: string[];
  /** once ended it stays ended, also when the new danger is taken back */
  ended?: boolean;
}
/**
 * The colour officers work with. A colour the officer raised is a minimum and stands. A lower one ends when the calculated colour
 * rises above what the officer saw, or when a danger they did not know of is reported.
 */
export function colourInUse(calculated: Band, safety: readonly string[], o: OverrideFacts | null): { band: Band; lapsed: boolean } {
  if (!o?.band) return { band: calculated, lapsed: false };
  const higher = rankOf(o.band) > rankOf(calculated) ? o.band : calculated;
  if (rankOf(o.band) >= rankOf(o.calculatedBand)) return { band: higher, lapsed: false }; // raised or confirmed: a minimum
  if (o.ended) return { band: calculated, lapsed: true };
  if (higher === o.band) return { band: o.band, lapsed: false };
  const lapsed = rankOf(calculated) > rankOf(o.calculatedBand) || safety.some((f) => (SAFETY_FACTS as readonly string[]).includes(f) && !o.safetyFacts.includes(f));
  return { band: lapsed ? calculated : o.band, lapsed };
}
