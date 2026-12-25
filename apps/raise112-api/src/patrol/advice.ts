// Which patrol units could go (FR-PATROL): by travel time on real roads, by what they are doing and what they can do.
// It is advice. A dispatcher decides, and nothing is sent to a unit from here.
import type { Pool } from "pg";
import { askSources, type SourceConfigs, type SourceStatus } from "@puda/api-integrations";
import { writeAudit } from "../audit";
import { inTransaction } from "../db";
import { recordsOf, UNIT_FRESH_MS } from "../geo/nearby";
import { metresBetween } from "../geo/repeats";
import type { Meet } from "../access";
import type { Caller } from "../incidents";
import type { Direction } from "../leads/direction";
import { categoryOf, pointOf, standing, type Subject } from "../risk/findings";
import { myTurn, ON_ROAD_M, type Reach, type RoadMap, type Snap } from "../routing/roads";
import { findRoutes, routesAbout, type EscapeRoute, type EscapeRoutes, type StopPoint } from "../routing/routes";
import { addUpdate } from "../understanding/store";

const ASKED_M = 10_000;
/** the whole answer must be there within 3 seconds (AC-PAT-1) */
const SOURCE_MS = 2000;
/** a unit farther off than this is no help */
const LIMIT_S = 60 * 60;
/** a unit on another task counts as this much later, one without what the call needs as this much */
const BUSY_S = 600;
const LACKS_S = 180;
/** only so many units are looked at, the nearest first; a busy one counts as this much farther */
const LOOKED_AT = 60;
const BUSY_M = 4000;
/** clocks of units may run this much ahead */
const AHEAD_MS = 60_000;
const LISTED = 10;
const TOO_ROUGH_M = 3000;
const NEEDS: { need: string; when: (category: string | null, facts: Map<string, string>) => boolean }[] = [
  { need: "women_help", when: (c) => c === "eve_teasing" || c === "stalking" || c === "sexual_harassment" },
  { need: "armed", when: (_c, f) => ["weapon_seen", "weapon_used", "attack_in_progress", "person_held"].some((n) => f.has(n)) },
];

export const SLOTS = ["MAIN", "BACKUP", "INTERCEPT"] as const;
export type Slot = (typeof SLOTS)[number];
export interface UnitOffer {
  id: string;
  callSign: string;
  type: string;
  status: "free" | "busy";
  minutes: number;
  /** what the call needs: has, and lacks */
  has: string[];
  lacks: string[];
  positionAt: string;
}
export interface Advice {
  /** NO_MAP: outside the road map, so there are no travel times */
  state: "OK" | "NO_PLACE" | "ROUGH" | "NO_MAP";
  about: string;
  /** the place is not exact: times are rough, and nobody is sent to wait at a junction */
  inexact: boolean;
  accuracyM: number | null;
  needs: string[];
  source: { status: SourceStatus; rejected: number; retrievedAt: string } | null;
  main: UnitOffer | null;
  backup: UnitOffer | null;
  /** ahead: it can be at the junction before they could be */
  intercept: { unit: UnitOffer; route: EscapeRoute["rank"]; at: StopPoint; ahead: boolean } | null;
  /** all that could go, best first: a dispatcher may choose another */
  units: UnitOffer[];
  total: number;
  /** left out because their position is over 5 minutes old (AC-PAT-2) */
  outOfDate: number;
  /** left out because no road leads from where they are, or it takes over an hour */
  noWay: number;
  /** not looked at, because so many others are nearer */
  farther: number;
  routes: Pick<EscapeRoutes, "direction" | "confidence" | "because">;
}

const needsOf = (s: Subject): string[] => NEEDS.filter((n) => n.when(categoryOf(s), standing(s.known))).map((n) => n.need);
/** A mark of what the advice rests on: the place, the direction and what the call needs. */
export const patrolAbout = (s: Subject): string => [routesAbout(s), ...needsOf(s)].join(" ");

export async function advise(cfgs: SourceConfigs, map: RoadMap | null, s: Subject, chosen: Direction | null | undefined, taken: ReadonlySet<string> = new Set(), clock: () => number = Date.now): Promise<Advice> {
  const scene = pointOf(s);
  const accuracy = s.place?.accuracyM;
  const needs = needsOf(s);
  await myTurn();
  const escape = findRoutes(map, s, chosen);
  const none: Advice = {
    state: "NO_PLACE", about: patrolAbout(s), inexact: accuracy === undefined || accuracy > 100, accuracyM: accuracy ?? null, needs, source: null, main: null, backup: null, intercept: null, units: [], total: 0, outOfDate: 0, noWay: 0, farther: 0,
    routes: { direction: escape.direction, confidence: escape.confidence, because: escape.because },
  };
  if (!scene) return none;
  if (accuracy !== undefined && accuracy >= TOO_ROUGH_M) return { ...none, state: "ROUGH" };
  const target = map && map.toBorder(scene) > 0 ? map.snap(scene) : null;
  if (!map || !target) return { ...none, state: "NO_MAP" };

  const cfg = cfgs.units && { ...cfgs.units, timeoutMs: Math.min(cfgs.units.timeoutMs ?? SOURCE_MS, SOURCE_MS) };
  const [a] = await askSources({ units: cfg }, ["units"], { incidentId: s.incidentId, at: new Date(s.receivedAt).toISOString(), category: null, location: { ...scene, radiusM: ASKED_M } });
  const now = clock();
  const rows = recordsOf([a], "units") ?? [];
  const age = (u: (typeof rows)[number]) => now - Date.parse(u.recordTime);
  const fresh = rows.filter((u) => age(u) <= UNIT_FRESH_MS && age(u) >= -AHEAD_MS); // a time still to come says nothing about how old a position is
  const far = (u: (typeof rows)[number]) => metresBetween(scene, u.data) + (u.data.status === "busy" || taken.has(u.id) ? BUSY_M : 0);
  const looked = fresh.length <= LOOKED_AT ? fresh : fresh.map((u) => ({ u, m: far(u) })).sort((x, y) => x.m - y.m).slice(0, LOOKED_AT).map((x) => x.u);
  const placed = looked.flatMap((u) => { const at = map.snap(u.data, ON_ROAD_M); return at ? [{ u, at }] : []; });
  type Placed = (typeof placed)[number];
  /** Drive times to `target` for these units; the search ends when it has met them all. */
  const times = async (target: Snap, units: Placed[], limitS: number) => {
    await myTurn();
    const open = new Set(units.flatMap(({ at }) => map.ends(at, "from").map((e) => e.node)));
    return map.reach(target, "to", limitS, (n) => (open.delete(n) && open.size === 0 ? "END" : undefined));
  };
  const offer = ({ u, at }: Placed, to: Snap, r: Reach): (UnitOffer & { seconds: number; cost: number }) | null => {
    const seconds = map.secondsTo(at, to, r);
    if (!(seconds <= LIMIT_S)) return null;
    const own = (u.data.capabilities ?? []).map((c) => c.trim().toLowerCase().replace(/[\s-]+/g, "_"));
    const lacks = needs.filter((n) => !own.includes(n));
    const status = taken.has(u.id) ? "busy" : u.data.status; // accepted for another incident: the unit's own system may not know yet
    return {
      id: u.id, callSign: u.data.callSign, type: u.data.type, status, minutes: Math.max(1, Math.round(seconds / 60)), has: needs.filter((n) => own.includes(n)), lacks, positionAt: u.recordTime,
      seconds, cost: seconds + (status === "busy" ? BUSY_S : 0) + lacks.length * LACKS_S,
    };
  };
  const best = (x: { cost: number; id: string }, y: { cost: number; id: string }) => x.cost - y.cost || (x.id < y.id ? -1 : 1);
  const toScene = await times(target, placed, LIMIT_S);
  const all = placed.flatMap((p) => offer(p, target, toScene) ?? []).sort(best);
  const show = ({ seconds: _s, cost: _c, ...u }: (typeof all)[number]): UnitOffer => u;
  const [main, backup] = all;

  // Someone who waits ahead of them; not when the place is inexact. The first route counts most.
  const rest = none.inexact ? [] : placed.filter(({ u }) => u.id !== main?.id && u.id !== backup?.id);
  const stops = rest.length ? escape.routes.flatMap((route, rank) => route.stops.map((at) => ({ route, rank, at, stop: map.at(at.node), themS: (Date.parse(at.soonest) - now) / 1000 }))) : [];
  const waitsAt = async ({ route, rank, at, stop, themS }: (typeof stops)[number], limitS: number) => {
    const r = await times(stop, rest, limitS);
    return rest.flatMap((p) => {
      const unit = offer(p, stop, r);
      return unit && unit.seconds <= limitS ? [{ unit, route: route.rank, at, rank, cost: unit.cost, id: unit.id, ahead: unit.seconds <= themS }] : [];
    });
  };
  const order = (x: Wait, y: Wait) => Number(x.unit.status === "busy") - Number(y.unit.status === "busy") || x.rank - y.rank || best(x, y);
  type Wait = Awaited<ReturnType<typeof waitsAt>>[number];
  let waits: Wait[] = [];
  // who can be there before them is a short search; only when nobody can, a junction they may have passed already is looked at
  for (const x of stops) if (x.themS > 0) waits.push(...(await waitsAt(x, Math.min(x.themS, LIMIT_S))));
  for (let rank = 0; !waits.length && rank < escape.routes.length; rank++) for (const x of stops) if (x.rank === rank) waits.push(...(await waitsAt(x, LIMIT_S)));
  waits = waits.sort(order);
  const wait = waits[0];
  return {
    ...none, state: "OK", source: { status: a.status, rejected: a.rejected, retrievedAt: a.retrievedAt },
    main: main ? show(main) : null, backup: backup ? show(backup) : null, intercept: wait ? { unit: show(wait.unit), route: wait.route, at: wait.at, ahead: wait.ahead } : null,
    units: [...all.slice(0, LISTED), ...all.slice(LISTED).filter((u) => u.id === wait?.unit.id)].map(show), total: all.length, outOfDate: rows.length - fresh.length, noWay: looked.length - all.length, farther: fresh.length - looked.length,
  };
}

/** The unit of this decision (alias d, advice a) was chosen for another incident later, so it is no longer coming here. */
const MOVED_ON = `EXISTS (SELECT 1 FROM raise112.patrol_decision e JOIN raise112.patrol_advice b USING (advice_id) WHERE e.chosen_unit = d.chosen_unit AND e.at > d.at AND b.incident_id <> a.incident_id)`;
/** What stands on every incident: the newest choice for each place, while its unit is still coming. Rejecting a later suggestion does not undo it. */
const STANDING = `SELECT incident_id, slot, chosen_unit, at FROM (SELECT DISTINCT ON (a.incident_id, d.slot) a.incident_id, d.slot, d.chosen_unit, d.at, ${MOVED_ON} AS moved_on
  FROM raise112.patrol_decision d JOIN raise112.patrol_advice a USING (advice_id)
  WHERE d.chosen_unit IS NOT NULL AND d.at > clock_timestamp() - interval '1 hour' ORDER BY a.incident_id, d.slot, d.at DESC) n WHERE NOT moved_on`;
/** Units chosen for other incidents within the hour, and the time of this look by the database's clock. */
export async function takenElsewhere(db: Pool, incidentId: string): Promise<{ taken: Set<string>; at: string }> {
  const at = (await db.query("SELECT clock_timestamp()::text AS at")).rows[0].at; // first: what is decided from here on, the advice does not know
  const r = await db.query(`SELECT chosen_unit FROM (${STANDING}) s WHERE incident_id <> $1`, [incidentId]);
  return { taken: new Set(r.rows.map((x) => x.chosen_unit)), at };
}

/** Keeps the advice as it is shown, so that decisions refer to it. `began`: when its making began. */
export async function saveAdvice(pool: Pool, who: Caller, incidentId: string, advice: Advice, began: string): Promise<string> {
  return (await pool.query("INSERT INTO raise112.patrol_advice (incident_id, user_id, advice, at) VALUES ($1, $2, $3, $4) RETURNING advice_id", [incidentId, who.userId, JSON.stringify(advice), began])).rows[0].advice_id;
}

export type Decision = { slot: Slot; action: "ACCEPT" | "REJECT" | "CHANGE"; unitId?: string; reason?: string };
export type Refusal = "ADVICE_CHANGED" | "ADVICE_UNKNOWN" | "ADVICE_OLD" | "ALREADY_DECIDED" | "UNIT_TAKEN" | "UNIT_UNKNOWN" | "NOTHING_TO_ACCEPT";
export interface DecisionView { adviceId: string; slot: Slot; action: Decision["action"]; at: string; unitId: string | null; callSign: string | null; suggested: string | null; /** the unit was chosen for another incident later */ movedOn: boolean }
/** What was decided on this incident, newest first. */
export async function readDecisions(pool: Pool, incidentId: string): Promise<DecisionView[]> {
  const r = await pool.query(
    `SELECT d.advice_id, d.slot, d.action, d.at, d.chosen_unit, ${MOVED_ON} AS moved_on,
            (SELECT u->>'callSign' FROM jsonb_array_elements(a.advice->'units') u WHERE u->>'id' = d.chosen_unit LIMIT 1) AS call_sign,
            CASE d.slot WHEN 'MAIN' THEN a.advice->'main'->>'callSign' WHEN 'BACKUP' THEN a.advice->'backup'->>'callSign' ELSE a.advice->'intercept'->'unit'->>'callSign' END AS suggested
       FROM raise112.patrol_decision d JOIN raise112.patrol_advice a USING (advice_id) WHERE a.incident_id = $1 ORDER BY d.at DESC LIMIT 20`,
    [incidentId],
  );
  return r.rows.map((x) => ({ adviceId: x.advice_id, slot: x.slot, action: x.action, at: x.at.toISOString(), unitId: x.chosen_unit, callSign: x.call_sign, suggested: x.suggested, movedOn: x.moved_on }));
}

/** The unit chosen to go to each incident, for lists: whether anybody is on it yet. */
export async function chosenUnits(pool: Pool, ids: string[]): Promise<Map<string, { callSign: string | null; at: string }>> {
  if (!ids.length) return new Map();
  const r = await pool.query(
    `SELECT DISTINCT ON (a.incident_id) a.incident_id, d.at, ${MOVED_ON} AS moved_on, (SELECT u->>'callSign' FROM jsonb_array_elements(a.advice->'units') u WHERE u->>'id' = d.chosen_unit LIMIT 1) AS call_sign
       FROM raise112.patrol_decision d JOIN raise112.patrol_advice a USING (advice_id) WHERE a.incident_id = ANY($1::uuid[]) AND d.slot = 'MAIN' AND d.chosen_unit IS NOT NULL ORDER BY a.incident_id, d.at DESC`,
    [ids],
  );
  return new Map(r.rows.filter((x) => !x.moved_on).map((x) => [x.incident_id, { callSign: x.call_sign, at: x.at.toISOString() }]));
}
/** Where a unit was last chosen to wait, for the officers on their way. */
export async function readMeet(pool: Pool, incidentId: string, about: string): Promise<Meet | undefined> {
  const x = (await pool.query(
    `SELECT d.at, ${MOVED_ON} AS moved_on, a.advice->>'about' AS about, a.advice->'intercept'->'at' AS stop, (SELECT u->>'callSign' FROM jsonb_array_elements(a.advice->'units') u WHERE u->>'id' = d.chosen_unit LIMIT 1) AS call_sign
       FROM raise112.patrol_decision d JOIN raise112.patrol_advice a USING (advice_id) WHERE a.incident_id = $1 AND d.slot = 'INTERCEPT' AND d.chosen_unit IS NOT NULL ORDER BY d.at DESC LIMIT 1`,
    [incidentId],
  )).rows[0];
  return x?.stop && x.call_sign && !x.moved_on ? { callSign: x.call_sign, roads: x.stop.roads, soonest: x.stop.soonest, at: x.at.toISOString(), changed: x.about !== about } : undefined;
}

/** Records what the dispatcher decided about one place of the advice. The caller must have checked their right to the incident. */
export async function decide(pool: Pool, who: Caller, incidentId: string, adviceId: string, about: string, d: Decision): Promise<"OK" | Refusal> {
  return inTransaction(pool, async (c) => {
    // the unit first and then all its incidents in one order, so that two decisions never wait for each other
    const wanted = d.action === "REJECT" ? null : (d.unitId ?? (await c.query("SELECT CASE $2 WHEN 'MAIN' THEN advice->'main'->>'id' WHEN 'BACKUP' THEN advice->'backup'->>'id' ELSE advice->'intercept'->'unit'->>'id' END AS id FROM raise112.patrol_advice WHERE advice_id = $1", [adviceId, d.slot])).rows[0]?.id ?? null);
    let leaves: { incident_id: string; slot: Slot }[] = [];
    if (wanted) {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended('raise112 unit ' || $1, 0))", [wanted]); // two incidents may want it at the same moment
      leaves = (await c.query(
        `SELECT incident_id, slot FROM (SELECT DISTINCT ON (a.incident_id, d.slot) a.incident_id, d.slot, d.chosen_unit, ${MOVED_ON} AS moved_on FROM raise112.patrol_decision d JOIN raise112.patrol_advice a USING (advice_id)
           WHERE d.chosen_unit IS NOT NULL AND a.incident_id IN (SELECT b.incident_id FROM raise112.patrol_decision e JOIN raise112.patrol_advice b USING (advice_id) WHERE e.chosen_unit = $1 AND b.incident_id <> $2)
           ORDER BY a.incident_id, d.slot, d.at DESC) s WHERE chosen_unit = $1 AND NOT moved_on`, [wanted, incidentId])).rows;
    }
    await c.query("SELECT 1 FROM raise112.incident WHERE incident_id = ANY($1::uuid[]) ORDER BY incident_id FOR UPDATE", [[incidentId, ...leaves.map((x) => x.incident_id)]]);
    const row = (await c.query("SELECT advice, at::text AS at, at < clock_timestamp() - $3 * interval '1 millisecond' AS old FROM raise112.patrol_advice WHERE advice_id = $1 AND incident_id = $2", [adviceId, incidentId, UNIT_FRESH_MS])).rows[0];
    if (!row) return "ADVICE_UNKNOWN";
    const advice = row.advice as Advice;
    const suggested = d.slot === "MAIN" ? advice.main : d.slot === "BACKUP" ? advice.backup : (advice.intercept?.unit ?? null);
    const made = (await c.query("SELECT slot, chosen_unit FROM raise112.patrol_decision WHERE advice_id = $1", [adviceId])).rows;
    if (made.some((m) => m.slot === d.slot)) return "ALREADY_DECIDED";
    if (row.old && d.action !== "REJECT") return "ADVICE_OLD"; // the units have moved since
    if (advice.about !== about && d.action !== "REJECT") return "ADVICE_CHANGED"; // the call says something else now
    if (d.action !== "CHANGE" && !suggested) return "NOTHING_TO_ACCEPT";
    const chosen = d.action === "REJECT" ? null : d.action === "ACCEPT" ? suggested : (advice.units.find((u) => u.id === d.unitId) ?? null);
    if (d.action === "ACCEPT" && d.unitId && d.unitId !== suggested?.id) return "UNIT_UNKNOWN";
    if (d.action === "CHANGE" && (!chosen || chosen.id === suggested?.id)) return "UNIT_UNKNOWN";
    if (chosen && made.some((m) => m.chosen_unit === chosen.id)) return "UNIT_TAKEN";
    if (chosen) {
      const standing = (await c.query(`SELECT incident_id, slot, chosen_unit, at > $1 AS since FROM (${STANDING}) s`, [row.at])).rows;
      const here = standing.filter((x) => x.incident_id === incidentId);
      if (here.some((x) => x.slot === d.slot && x.since)) return "ALREADY_DECIDED"; // by someone else, after this advice was made: their unit is not to be doubled
      if (here.some((x) => x.slot !== d.slot && x.chosen_unit === chosen.id)) return "UNIT_TAKEN";
      // elsewhere: a dispatcher who saw it as busy may still take it, unless that came later
      if (standing.some((x) => x.incident_id !== incidentId && x.chosen_unit === chosen.id && (x.since || chosen.status !== "busy"))) return "UNIT_TAKEN";
    }
    await c.query("INSERT INTO raise112.patrol_decision (advice_id, slot, action, suggested_unit, chosen_unit, reason, user_id) VALUES ($1, $2, $3, $4, $5, $6, $7)", [adviceId, d.slot, d.action, suggested?.id ?? null, chosen?.id ?? null, d.reason ?? null, who.userId]);
    await addUpdate(c, incidentId, "PATROL", { slot: d.slot, action: d.action, unit: chosen?.callSign ?? null, suggested: suggested?.callSign ?? null, reason: d.reason ?? null }, { userId: who.userId, role: "dispatcher" });
    // their officers must learn that it is not coming; to which incident it went is not theirs to know
    for (const x of leaves) await addUpdate(c, x.incident_id, "PATROL", { slot: x.slot, action: "MOVED", unit: chosen?.callSign ?? null }, { userId: who.userId, role: "dispatcher" });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "PATROL_DECIDED", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { slot: d.slot, action: d.action, suggested: suggested?.id ?? null, chosen: chosen?.id ?? null } });
    return "OK";
  });
}
