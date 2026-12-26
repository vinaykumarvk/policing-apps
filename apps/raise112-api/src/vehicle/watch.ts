// Watched vehicles (AC-VEH-1): the vehicle source is asked every second or so, and a new sighting goes onto the incident at once.
// A named officer sets each watch with a reason, and it ends by itself.
import type { Pool, PoolClient } from "pg";
import { askSources, type SourceConfigs } from "@puda/api-integrations";
import { logWarn } from "@puda/api-core";
import { writeAudit } from "../audit";
import { inTransaction } from "../db";
import { recordsOf } from "../geo/nearby";
import { metresBetween } from "../geo/repeats";
import type { Caller } from "../incidents";
import { fromScene } from "../leads/direction";
import { addUpdate } from "../understanding/store";
import { plain } from "./search";

export const WATCH_HOURS = 24;
export const MOST_WATCHES = 5;
/** of one watch, on a page */
const MOST_SIGHTINGS = 200;
const EVERY_MS = 1000;
const SOURCE_MS = 2000;
const AT_ONCE = 250; // 50 incidents with five each (NFR-3)
const LEASE_MS = 15_000;
const AHEAD_MS = 2 * 60_000;
const NEWEST = 5;
const SAME_PLACE_MS = 10 * 60_000;
const MOVED_M = 200;
const LOCKED = "55P03";

export interface WatchView {
  watchId: string;
  registration: string;
  reason: string;
  role: string;
  since: string;
  until: string;
  /** it is over; kept because of its sightings */
  ended: boolean;
  /** the source has stopped answering: no sighting then means nothing */
  failing: boolean;
  /** it has answered at least once */
  checked: boolean;
  sightings: { seenAt: string; latitude: number | null; longitude: number | null; confidence: number; from: ReturnType<typeof fromScene>; /** an officer keeps it for the case: it is not deleted after the set period */ used: boolean }[];
}

export async function readWatches(db: Pool | PoolClient, incidentId: string, scene: Parameters<typeof fromScene>[0]): Promise<WatchView[]> {
  const r = await db.query(
    `SELECT w.*, w.ends_at <= clock_timestamp() AS ended, COALESCE(s.seen, '[]') AS seen FROM raise112.vehicle_watch w
       CROSS JOIN LATERAL (SELECT json_agg(x.sighting::jsonb || jsonb_build_object('used', x.used_at IS NOT NULL) ORDER BY x.seen_at DESC) AS seen FROM (SELECT seen_at, sighting, used_at FROM raise112.vehicle_sighting WHERE watch_id = w.watch_id ORDER BY seen_at DESC LIMIT ${MOST_SIGHTINGS}) x) s
      WHERE w.incident_id = $1 AND (w.ends_at > clock_timestamp() OR s.seen IS NOT NULL) ORDER BY ended, w.started_at DESC, w.watch_id LIMIT 20`,
    [incidentId],
  );
  return r.rows.map((w) => ({ watchId: w.watch_id, registration: w.registration, reason: w.reason, role: w.role_key, since: w.started_at.toISOString(), until: w.ends_at.toISOString(), ended: w.ended, failing: w.failing && !w.ended, checked: w.answered_at !== null, sightings: w.seen.map((s: WatchView["sightings"][number]) => ({ ...s, from: fromScene(scene, s) })) }));
}
/** How many sightings an incident has. An open page opens it again at once when this grows. */
export const countSightings = async (db: Pool, incidentId: string): Promise<number> =>
  Number((await db.query("SELECT count(*) AS n FROM raise112.vehicle_sighting s JOIN raise112.vehicle_watch w USING (watch_id) WHERE w.incident_id = $1", [incidentId])).rows[0].n);

/** The newest sighting of each incident that has one, for lists. */
export async function lastSightings(db: Pool, ids: string[]): Promise<Map<string, { registration: string; seenAt: string }>> {
  if (!ids.length) return new Map();
  const r = await db.query("SELECT DISTINCT ON (w.incident_id) w.incident_id, w.registration, s.seen_at FROM raise112.vehicle_watch w JOIN raise112.vehicle_sighting s USING (watch_id) WHERE w.incident_id = ANY($1::uuid[]) AND w.ends_at > clock_timestamp() ORDER BY w.incident_id, s.seen_at DESC", [ids]);
  return new Map(r.rows.map((x) => [x.incident_id, { registration: x.registration, seenAt: x.seen_at.toISOString() }]));
}

const lock = (c: PoolClient, id: string) => c.query("SELECT 1 FROM raise112.incident WHERE incident_id = $1 FOR UPDATE", [id]);

export async function startWatch(pool: Pool, who: Caller, role: string, incidentId: string, registration: string, reason: string): Promise<"OK" | "WATCHED" | "TOO_MANY_WATCHES"> {
  return inTransaction(pool, async (c) => {
    await lock(c, incidentId);
    const now = (await c.query("SELECT registration FROM raise112.vehicle_watch WHERE incident_id = $1 AND ends_at > clock_timestamp()", [incidentId])).rows;
    if (now.some((w) => w.registration === registration)) return "WATCHED";
    if (now.length >= MOST_WATCHES) return "TOO_MANY_WATCHES";
    const id = (await c.query("INSERT INTO raise112.vehicle_watch (incident_id, registration, reason, user_id, role_key, ends_at) VALUES ($1, $2, $3, $4, $5, clock_timestamp() + $6 * interval '1 hour') RETURNING watch_id", [incidentId, registration, reason, who.userId, role, WATCH_HOURS])).rows[0].watch_id;
    await addUpdate(c, incidentId, "VEHICLE", { action: "WATCH", registration, reason }, { userId: who.userId, role });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "VEHICLE_WATCH", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", purpose: reason, detail: { watch: id } });
    return "OK";
  });
}

export async function endWatch(pool: Pool, who: Caller, role: string, incidentId: string, watchId: string): Promise<"OK" | "NOT_WATCHED"> {
  return inTransaction(pool, async (c) => {
    await lock(c, incidentId);
    const w = (await c.query("UPDATE raise112.vehicle_watch SET ends_at = clock_timestamp() WHERE watch_id = $1 AND incident_id = $2 AND ends_at > clock_timestamp() RETURNING registration", [watchId, incidentId])).rows[0];
    if (!w) return "NOT_WATCHED";
    await addUpdate(c, incidentId, "VEHICLE", { action: "UNWATCH", registration: w.registration }, { userId: who.userId, role });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "VEHICLE_WATCH_END", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { watch: watchId } });
    return "OK";
  });
}

/** Marks a sighting as used for the case, or takes that back. Also after closing: it changes nothing but how long it is kept. */
export async function markUsed(pool: Pool, who: Caller, role: string, incidentId: string, watchId: string, seenAt: string, used: boolean): Promise<"OK" | "NO_SIGHTING"> {
  return inTransaction(pool, async (c) => {
    await lock(c, incidentId);
    const s = (await c.query("SELECT w.registration, s.used_at IS NOT NULL AS used FROM raise112.vehicle_sighting s JOIN raise112.vehicle_watch w USING (watch_id) WHERE w.watch_id = $1 AND w.incident_id = $2 AND s.seen_at = $3", [watchId, incidentId, seenAt])).rows[0];
    if (!s) return "NO_SIGHTING";
    if (s.used === used) return "OK";
    const done = await c.query("UPDATE raise112.vehicle_sighting SET used_by = $3, used_at = CASE WHEN $3::text IS NULL THEN NULL ELSE clock_timestamp() END WHERE watch_id = $1 AND seen_at = $2", [watchId, seenAt, used ? who.userId : null]);
    if (!done.rowCount) return "NO_SIGHTING"; // deleted this moment
    await addUpdate(c, incidentId, "VEHICLE", { action: used ? "USED" : "UNUSED", registration: s.registration, seenAt }, { userId: who.userId, role });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: used ? "SIGHTING_USED" : "SIGHTING_UNUSED", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { watch: watchId, seenAt } });
    return "OK";
  });
}

/** Starts asking for the watches that are due and does not wait: one slow answer or one locked incident holds up no other. */
export async function startWatches(pool: Pool, cfgs: SourceConfigs, running: Set<Promise<void>>): Promise<number> {
  const room = AT_ONCE - running.size;
  if (room <= 0) return 0;
  // Several servers may run it: `ask_at` is a lease, longer than any one asking takes, and is set to the next time at its end
  const due = (await pool.query(
    `UPDATE raise112.vehicle_watch w SET ask_at = clock_timestamp() + $2 * interval '1 millisecond' FROM raise112.incident i
      WHERE i.incident_id = w.incident_id AND w.watch_id = ANY(ARRAY(SELECT watch_id FROM raise112.vehicle_watch WHERE ask_at <= clock_timestamp() AND ends_at > clock_timestamp() ORDER BY ask_at LIMIT $1 FOR UPDATE SKIP LOCKED))
      RETURNING w.watch_id, w.incident_id, w.registration, w.failing, w.answered_at, i.received_at`,
    [room, LEASE_MS],
  )).rows as Due[];
  const cfg = cfgs.vehicles && { ...cfgs.vehicles, timeoutMs: Math.min(cfgs.vehicles.timeoutMs ?? SOURCE_MS, SOURCE_MS) };
  for (const w of due) {
    const from = Date.now();
    const one: Promise<void> = askOne(pool, { vehicles: cfg }, w)
      .catch((e) => (e as { code?: string }).code !== LOCKED && logWarn("a watched vehicle could not be updated", { watch_id: w.watch_id, code: (e as { code?: string }).code ?? (e as Error).name })) // no message: it may quote a number
      .then(() => pool.query("UPDATE raise112.vehicle_watch SET ask_at = clock_timestamp() + $2 * interval '1 millisecond' WHERE watch_id = $1", [w.watch_id, Math.max(0, EVERY_MS - (Date.now() - from))]))
      .then(() => undefined, () => undefined) // then the lease runs out
      .finally(() => running.delete(one));
    running.add(one);
  }
  return due.length;
}
/** One whole round. */
export async function askWatches(pool: Pool, cfgs: SourceConfigs): Promise<number> {
  const running = new Set<Promise<void>>();
  const n = await startWatches(pool, cfgs, running);
  await Promise.all(running);
  return n;
}

interface Due { watch_id: string; incident_id: string; registration: string; failing: boolean; answered_at: Date | null; received_at: Date }
interface Sighting { seenAt: string; latitude: number | null; longitude: number | null; confidence: number }
/** A vehicle that stands in front of a camera is seen every second: that is news only once in a while. */
const isNews = (x: Sighting, before: Sighting | undefined) => {
  if (!before || Date.parse(x.seenAt) - Date.parse(before.seenAt) >= SAME_PLACE_MS) return true;
  if (x.latitude === null || x.longitude === null) return false;
  if (before.latitude === null || before.longitude === null) return true; // now there is a place
  return metresBetween({ latitude: x.latitude, longitude: x.longitude }, { latitude: before.latitude, longitude: before.longitude }) >= MOVED_M;
};

async function askOne(pool: Pool, cfgs: SourceConfigs, w: Due): Promise<void> {
  const [a] = await askSources(cfgs, ["vehicles"], { incidentId: w.incident_id, at: new Date().toISOString(), category: null, location: null, params: { plate: w.registration } });
  const rows = recordsOf([a], "vehicles");
  // From the call on: a sighting between the call and the watch counts too, an older one says nothing about this crime. A time
  // still to come is a fault of the source, and would stand above every real sighting.
  const latest = Date.now() + AHEAD_MS;
  const seen = (rows ?? []).flatMap((r): Sighting[] => {
    const at = r.data.seenAt ? Date.parse(r.data.seenAt) : NaN;
    if (plain(r.data.registration) !== w.registration || !(at >= w.received_at.getTime() && at <= latest)) return [];
    return [{ seenAt: new Date(at).toISOString(), latitude: r.data.latitude ?? null, longitude: r.data.longitude ?? null, confidence: r.confidence }];
  }).sort((x, y) => (x.seenAt < y.seenAt ? -1 : 1)).reduce<Sighting[]>((all, x) => (isNews(x, all.at(-1)) ? [...all, x] : all), []).slice(-NEWEST); // repeats go first, so that they push no other place out
  const failing = !rows || (a.rejected > 0 && !seen.length); // what could not be read may have been this vehicle
  if (!seen.length && w.failing === failing && (w.answered_at || failing)) return void (failing || (await pool.query("UPDATE raise112.vehicle_watch SET answered_at = clock_timestamp() WHERE watch_id = $1", [w.watch_id])));
  await inTransaction(pool, async (c) => {
    await c.query("SELECT 1 FROM raise112.incident WHERE incident_id = $1 FOR UPDATE NOWAIT", [w.incident_id]); // a locked incident is asked again in a second; waiting would use up the connections
    if (!(await c.query("SELECT 1 FROM raise112.vehicle_watch WHERE watch_id = $1 AND ends_at > clock_timestamp()", [w.watch_id])).rowCount) return;
    for (const x of seen) {
      const old = (await c.query("SELECT seen_at, sighting FROM raise112.vehicle_sighting WHERE watch_id = $1 AND seen_at <= $2 ORDER BY seen_at DESC LIMIT 1", [w.watch_id, x.seenAt])).rows[0];
      if (old && old.seen_at.toISOString() === x.seenAt) {
        if (old.sighting.latitude !== null || x.latitude === null) continue;
        await c.query("UPDATE raise112.vehicle_sighting SET sighting = $3 WHERE watch_id = $1 AND seen_at = $2", [w.watch_id, x.seenAt, JSON.stringify(x)]); // the place came later
        await c.query("UPDATE raise112.incident SET changed_at = clock_timestamp() WHERE incident_id = $1", [w.incident_id]);
        continue;
      }
      if (!isNews(x, old?.sighting)) continue;
      await c.query("INSERT INTO raise112.vehicle_sighting (watch_id, seen_at, sighting) VALUES ($1, $2, $3)", [w.watch_id, x.seenAt, JSON.stringify(x)]);
      await addUpdate(c, w.incident_id, "VEHICLE", { action: "SEEN", registration: w.registration, seenAt: x.seenAt });
    }
    await c.query("UPDATE raise112.vehicle_watch SET failing = $2, answered_at = CASE WHEN $2 THEN answered_at ELSE clock_timestamp() END WHERE watch_id = $1", [w.watch_id, failing]);
    if (w.failing !== failing || (!failing && !w.answered_at)) await c.query("UPDATE raise112.incident SET changed_at = clock_timestamp() WHERE incident_id = $1", [w.incident_id]);
  });
}
