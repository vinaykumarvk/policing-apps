// Insight cards (FR-CARD): at most five, the most urgent first, each with its reason, source and time. Fixed rules over what
// the sources answered: no AI is asked, and a card is left out when its number is not known (AC-CARD-2).
import { CAMERA_ROLES, INSIGHT_ROLES, LEAD_ROLES, ROUTE_ROLES, VEHICLE_ROLES, type RaiseRole } from "./access";
import type { DecisionView } from "./patrol/advice";
import { heard, methods, standing, SIMILAR_DAYS, SIMILAR_M, NEAR_M, CAMERAS_M, FREE_LISTED, traitsOf, type Answers, type Asked, type ByMethod, type Subject } from "./risk/findings";
import type { ScoreView } from "./risk/store";
import type { WatchView } from "./vehicle/watch";

export const MOST_CARDS = 5;
const JUST_SEEN_MS = 30 * 60_000;
const URGENT = 80;
/** beyond this the place is only roughly known, and the card says so */
const EXACT_M = 100;
/** beyond this nothing can be said about which unit is nearest */
const UNIT_PLACE_M = 1000;
export type CardKind = "DANGER" | "SEEN" | "NO_UNIT" | "UNIT" | "VEHICLE" | "OFFENDERS" | "SIMILAR" | "CAMERAS";
export interface Card {
  kind: CardKind;
  urgent: boolean;
  /** what the sentence on the screen is made of */
  values: Record<string, string | number | boolean | string[] | null>;
  source: Asked | "call" | "anpr";
  /** when the source said so */
  at: string;
  /** the panel that has more, or where the officer can act */
  open: "patrol" | "vehicles" | "leads" | "nearby" | "cameras";
}
export interface Insights {
  cards: Card[];
  /** sources without an answer: what they know is on no card */
  silent: string[];
  /** sources that could not be used, because the place or the kind of crime is not known well enough */
  unweighed: string[];
  /** so many free units are chosen for other incidents that it is not known whether another one is near */
  unitsUnsure?: boolean;
  asking: boolean;
}

export function insights(via: readonly RaiseRole[], s: Subject, score: ScoreView | undefined, answers: Answers, watches: readonly WatchView[], decisions: readonly DecisionView[], taken: ReadonlySet<string>, now = Date.now()): Insights | undefined {
  const may = (roles: readonly RaiseRole[]) => roles.some((r) => via.includes(r));
  if (!may(INSIGHT_ROLES)) return undefined;
  const h = heard(s, answers, now);
  const facts = standing(s.known);
  const told = (id: Asked) => new Date(answers[id]!.answeredAt!).toISOString();
  const top = (b: ByMethod | undefined, keys: readonly string[]) => Math.max(0, ...keys.map((k) => b?.[k] ?? 0));
  const accuracy = s.place?.accuracyM ?? Infinity;
  /** no exact distance from a place that is not exact */
  const about: Record<string, number | boolean> = accuracy <= EXACT_M ? {} : Number.isFinite(accuracy) ? { accuracyM: Math.round(accuracy) } : { inexact: true };
  let unitsUnsure = false;
  const unweighed = new Set<string>(h.unweighed);
  const found: (Omit<Card, "urgent"> & { weight: number })[] = [];

  if (score?.floor) found.push({ kind: "DANGER", weight: score.floor.id === "LIFE_DANGER" ? 100 : 85, values: { rule: score.floor.id, facts: score.floor.facts }, source: "call", at: score.at, open: "patrol" });

  const seen = watches.flatMap((w) => (w.sightings[0] && !w.ended ? [{ registration: w.registration, ...w.sightings[0] }] : [])).sort((a, b) => (a.seenAt < b.seenAt ? 1 : -1))[0];
  if (seen && may(VEHICLE_ROLES)) {
    found.push({ kind: "SEEN", weight: now - Date.parse(seen.seenAt) <= JUST_SEEN_MS ? 95 : 35, values: { registration: seen.registration, distanceM: seen.from?.distanceM ?? null, direction: seen.from?.direction ?? null, ...(seen.from ? about : {}) }, source: "anpr", at: seen.seenAt, open: "vehicles" });
  }

  // once a unit is chosen, the distance of some other free one is no news
  const main = decisions.find((d) => d.slot === "MAIN" && d.unitId);
  if (h.units && accuracy > UNIT_PLACE_M) unweighed.add("units");
  else if (h.units && may(ROUTE_ROLES) && (!main || main.movedOn)) {
    const { free } = h.units;
    const left = free?.find((u) => !taken.has(u.id)); // chosen for another incident: their own system may still say free
    unitsUnsure = !left && free?.length === FREE_LISTED && free[FREE_LISTED - 1].m <= NEAR_M; // there may be more, not listed
    const m = free ? (left?.m ?? null) : h.units.nearestM;
    if (unitsUnsure) { /* neither can be said */ }
    else if (m !== null && m <= NEAR_M) found.push({ kind: "UNIT", weight: 45, values: { distanceM: m, ...about }, source: "units", at: told("units"), open: "patrol" });
    else if (!h.units.stale) found.push({ kind: "NO_UNIT", weight: URGENT, values: { km: NEAR_M / 1000, ...about }, source: "units", at: told("units"), open: "patrol" });
  }

  if (h.vehicles?.linked && may(VEHICLE_ROLES)) found.push({ kind: "VEHICLE", weight: 60, values: { last4: facts.get("vehicle_number")!.slice(-4) }, source: "vehicles", at: told("vehicles"), open: "vehicles" });

  // the most for one trait. Others may share another trait, so each number is a "least", and neither is a part of the other
  const [alike, released] = [top(h.offenders?.relevant, traitsOf(facts)), top(h.offenders?.released, traitsOf(facts))];
  if (alike > 0 && may(LEAD_ROLES)) found.push({ kind: "OFFENDERS", weight: 55, values: { n: alike, km: NEAR_M / 1000, released, ...about }, source: "offenders", at: told("offenders"), open: "leads" });

  // a call and the FIR made from it are one crime, so the source that knows more speaks and nothing is added up
  const [calls, firs] = [h.calls112?.similar ?? 0, h.cctns?.similar ?? 0];
  const most = Math.max(calls, firs);
  if (most > 0) {
    const source = firs >= calls ? "cctns" : "calls112";
    const x = h[source]!;
    const method = top(x.byMethod, methods(facts));
    const last = ([["cctns", h.cctns?.lastAt], ["calls112", h.calls112?.lastAt]] as const).filter(([, t]) => t).sort((a, b) => b[1]! - a[1]!)[0];
    found.push({
      kind: "SIMILAR", weight: most >= 3 || method >= 2 ? 58 : 48, source, at: told(source), open: "nearby",
      values: { n: most, least: x.partial, km: SIMILAR_M / 1000, days: SIMILAR_DAYS, sameMethod: method, lastDays: last ? Math.floor((s.receivedAt - last[1]!) / 86_400_000) : null, lastFrom: last?.[0] ?? null, fits: x.fitsPattern, ...about },
    });
  }

  if (h.cameras && h.cameras.total > 0 && may(CAMERA_ROLES)) found.push({ kind: "CAMERAS", weight: 50, values: { n: h.cameras.working, of: h.cameras.total, least: h.cameras.partial, m: CAMERAS_M, ...about }, source: "cameras", at: told("cameras"), open: "cameras" });

  return {
    cards: found.sort((a, b) => b.weight - a.weight).slice(0, MOST_CARDS).map(({ weight, ...c }) => ({ ...c, urgent: weight >= URGENT })),
    silent: h.silent, unweighed: [...unweighed], ...(unitsUnsure ? { unitsUnsure } : {}), asking: score?.asking ?? true,
  };
}
