// Which patrol units could go (FR-PATROL): by travel time on real roads, by what they are doing and what they can do.
// It is advice. A dispatcher decides, and nothing is sent to a unit from here.
import type { Pool } from "pg";
import { askSources, type SourceConfigs, type SourceStatus } from "@puda/api-integrations";
import { writeAudit } from "../audit";
import { inTransaction } from "../db";
import { recordsOf, UNIT_FRESH_MS } from "../geo/nearby";
import type { Caller } from "../incidents";
import type { Direction } from "../leads/direction";
import { categoryOf, pointOf, standing, type Subject } from "../risk/findings";
import type { Reach, RoadMap, Snap } from "../routing/roads";
import { findRoutes, routesAbout, type EscapeRoute, type StopPoint } from "../routing/routes";
import { addUpdate } from "../understanding/store";

const ASKED_M = 10_000;
/** the whole answer must be there within 3 seconds (AC-PAT-1) */
const SOURCE_MS = 2000;
/** a unit farther off than this is no help */
const LIMIT_S = 60 * 60;
/** a unit on another task counts as this much later, one without what the call needs as this much */
const BUSY_S = 600;
const LACKS_S = 180;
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
  routes: { direction: Direction | null; confidence: "LOW" | "MEDIUM" };
}

const needsOf = (s: Subject): string[] => NEEDS.filter((n) => n.when(categoryOf(s), standing(s.known))).map((n) => n.need);
/** A mark of what the advice rests on: the place, the direction and what the call needs. */
export const patrolAbout = (s: Subject): string => [routesAbout(s), ...needsOf(s)].join(" ");

export async function advise(cfgs: SourceConfigs, map: RoadMap | null, s: Subject, chosen: Direction | null | undefined, clock: () => number = Date.now): Promise<Advice> {
  const scene = pointOf(s);
  const accuracy = s.place?.accuracyM;
  const needs = needsOf(s);
  const escape = findRoutes(map, s, chosen);
  const none: Advice = {
    state: "NO_PLACE", about: patrolAbout(s), inexact: accuracy === undefined || accuracy > 100, accuracyM: accuracy ?? null, needs, source: null, main: null, backup: null, intercept: null, units: [], total: 0, outOfDate: 0, noWay: 0,
    routes: { direction: escape.direction, confidence: escape.confidence },
  };
  if (!scene) return none;
  if (accuracy !== undefined && accuracy >= TOO_ROUGH_M) return { ...none, state: "ROUGH" };
  const target = map && map.toBorder(scene) > 0 ? map.snap(scene) : null;
  if (!map || !target) return { ...none, state: "NO_MAP" };

  const cfg = cfgs.units && { ...cfgs.units, timeoutMs: Math.min(cfgs.units.timeoutMs ?? SOURCE_MS, SOURCE_MS) };
  const [a] = await askSources({ units: cfg }, ["units"], { incidentId: s.incidentId, at: new Date(s.receivedAt).toISOString(), category: null, location: { ...scene, radiusM: ASKED_M } });
  const now = clock();
  const rows = recordsOf([a], "units") ?? [];
  const fresh = rows.filter((u) => now - Date.parse(u.recordTime) <= UNIT_FRESH_MS);
  const toScene = map.reach(target, "to", LIMIT_S);
  const offer = (u: (typeof rows)[number], from: Snap, to: Snap, r: Reach): (UnitOffer & { seconds: number; cost: number }) | null => {
    const seconds = map.secondsTo(from, to, r);
    if (!(seconds <= LIMIT_S)) return null;
    const own = (u.data.capabilities ?? []).map((c) => c.trim().toLowerCase().replace(/[\s-]+/g, "_"));
    const lacks = needs.filter((n) => !own.includes(n));
    return {
      id: u.id, callSign: u.data.callSign, type: u.data.type, status: u.data.status, minutes: Math.max(1, Math.round(seconds / 60)), has: needs.filter((n) => own.includes(n)), lacks, positionAt: u.recordTime,
      seconds, cost: seconds + (u.data.status === "busy" ? BUSY_S : 0) + lacks.length * LACKS_S,
    };
  };
  const placed = fresh.flatMap((u) => { const at = map.snap(u.data); return at ? [{ u, at }] : []; });
  const best = (x: { cost: number; id: string }, y: { cost: number; id: string }) => x.cost - y.cost || (x.id < y.id ? -1 : 1);
  const all = placed.flatMap(({ u, at }) => offer(u, at, target, toScene) ?? []).sort(best);
  const show = ({ seconds: _s, cost: _c, ...u }: (typeof all)[number]): UnitOffer => u;
  const [main, backup] = all;

  // Someone who waits ahead of them. The first route counts most; a junction they may have passed already counts last.
  const rest = placed.filter(({ u }) => u.id !== main?.id && u.id !== backup?.id);
  const waits = rest.length === 0 ? [] : escape.routes.flatMap((route, rank) => route.stops.flatMap((at) => {
    const stop = map.snap(at);
    if (!stop) return [];
    const r = map.reach(stop, "to", LIMIT_S);
    const them = Date.parse(at.soonest);
    return rest.flatMap(({ u, at: from }) => {
      const unit = offer(u, from, stop, r);
      return unit ? [{ unit, route: route.rank, at, rank, cost: unit.cost, id: u.id, ahead: now + unit.seconds * 1000 <= them }] : [];
    });
  }));
  waits.sort((x, y) => Number(y.ahead) - Number(x.ahead) || Number(x.unit.status === "busy") - Number(y.unit.status === "busy") || x.rank - y.rank || best(x, y));
  const wait = waits[0];
  return {
    ...none, state: "OK", source: { status: a.status, rejected: a.rejected, retrievedAt: a.retrievedAt },
    main: main ? show(main) : null, backup: backup ? show(backup) : null, intercept: wait ? { unit: show(wait.unit), route: wait.route, at: wait.at, ahead: wait.ahead } : null,
    units: [...all.slice(0, LISTED), ...all.slice(LISTED).filter((u) => u.id === wait?.unit.id)].map(show), total: all.length, outOfDate: rows.length - fresh.length, noWay: fresh.length - all.length,
  };
}

/** Keeps the advice as it is shown, so that decisions refer to it. */
export async function saveAdvice(pool: Pool, who: Caller, incidentId: string, advice: Advice): Promise<string> {
  return (await pool.query("INSERT INTO raise112.patrol_advice (incident_id, user_id, advice) VALUES ($1, $2, $3) RETURNING advice_id", [incidentId, who.userId, JSON.stringify(advice)])).rows[0].advice_id;
}

export type Decision = { slot: Slot; action: "ACCEPT" | "REJECT" | "CHANGE"; unitId?: string; reason?: string };
export type Refusal = "ADVICE_UNKNOWN" | "ADVICE_OLD" | "ALREADY_DECIDED" | "UNIT_TAKEN" | "UNIT_UNKNOWN" | "NOTHING_TO_ACCEPT";
/** Records what the dispatcher decided about one place of the advice. The caller must have checked their right to the incident. */
export async function decide(pool: Pool, who: Caller, incidentId: string, adviceId: string, d: Decision): Promise<"OK" | Refusal> {
  return inTransaction(pool, async (c) => {
    await c.query("SELECT 1 FROM raise112.incident WHERE incident_id = $1 FOR UPDATE", [incidentId]);
    const row = (await c.query("SELECT advice, at < clock_timestamp() - $3 * interval '1 millisecond' AS old FROM raise112.patrol_advice WHERE advice_id = $1 AND incident_id = $2", [adviceId, incidentId, UNIT_FRESH_MS])).rows[0];
    if (!row) return "ADVICE_UNKNOWN";
    const advice = row.advice as Advice;
    const suggested = d.slot === "MAIN" ? advice.main : d.slot === "BACKUP" ? advice.backup : (advice.intercept?.unit ?? null);
    const made = (await c.query("SELECT slot, chosen_unit FROM raise112.patrol_decision WHERE advice_id = $1", [adviceId])).rows;
    if (made.some((m) => m.slot === d.slot)) return "ALREADY_DECIDED";
    if (row.old && d.action !== "REJECT") return "ADVICE_OLD"; // the units have moved since
    if (d.action !== "CHANGE" && !suggested) return "NOTHING_TO_ACCEPT";
    const chosen = d.action === "REJECT" ? null : d.action === "ACCEPT" ? suggested : (advice.units.find((u) => u.id === d.unitId) ?? null);
    if (d.action === "CHANGE" && (!chosen || chosen.id === suggested?.id)) return "UNIT_UNKNOWN";
    if (chosen && made.some((m) => m.chosen_unit === chosen.id)) return "UNIT_TAKEN";
    await c.query("INSERT INTO raise112.patrol_decision (advice_id, slot, action, suggested_unit, chosen_unit, reason, user_id) VALUES ($1, $2, $3, $4, $5, $6, $7)", [adviceId, d.slot, d.action, suggested?.id ?? null, chosen?.id ?? null, d.reason ?? null, who.userId]);
    await addUpdate(c, incidentId, "PATROL", { slot: d.slot, action: d.action, unit: chosen?.callSign ?? null, suggested: suggested?.callSign ?? null, reason: d.reason ?? null }, { userId: who.userId, role: "dispatcher" });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "PATROL_DECIDED", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { slot: d.slot, action: d.action, suggested: suggested?.id ?? null, chosen: chosen?.id ?? null } });
    return "OK";
  });
}
