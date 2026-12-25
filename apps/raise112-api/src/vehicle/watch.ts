// Watched vehicles (AC-VEH-1): the vehicle source is asked every second or so, and a new sighting goes onto the incident at once.
// A named officer sets each watch with a reason, and it ends by itself.
import type { Pool, PoolClient } from "pg";
import { askSources, type SourceConfigs } from "@puda/api-integrations";
import { writeAudit } from "../audit";
import { inTransaction } from "../db";
import { recordsOf } from "../geo/nearby";
import type { Caller } from "../incidents";
import { fromScene } from "../leads/direction";
import { addUpdate } from "../understanding/store";
import { plain } from "./search";

export const WATCH_HOURS = 24;
export const MOST_WATCHES = 5;
const EVERY_MS = 1000;
const SOURCE_MS = 2000;
const AT_ONCE = 20;

export interface WatchView {
  watchId: string;
  registration: string;
  reason: string;
  role: string;
  since: string;
  until: string;
  /** the source has stopped answering: no sighting then means nothing */
  failing: boolean;
  sightings: { seenAt: string; latitude: number | null; longitude: number | null; confidence: number; from: ReturnType<typeof fromScene> }[];
}

export async function readWatches(db: Pool | PoolClient, incidentId: string, scene: Parameters<typeof fromScene>[0]): Promise<WatchView[]> {
  const r = await db.query(
    `SELECT w.*, COALESCE(s.seen, '[]') AS seen FROM raise112.vehicle_watch w
       CROSS JOIN LATERAL (SELECT json_agg(x.sighting ORDER BY x.seen_at DESC) AS seen FROM (SELECT seen_at, sighting FROM raise112.vehicle_sighting WHERE watch_id = w.watch_id ORDER BY seen_at DESC LIMIT 5) x) s
      WHERE w.incident_id = $1 AND w.ends_at > clock_timestamp() ORDER BY w.started_at, w.watch_id`,
    [incidentId],
  );
  return r.rows.map((w) => ({ watchId: w.watch_id, registration: w.registration, reason: w.reason, role: w.role_key, since: w.started_at.toISOString(), until: w.ends_at.toISOString(), failing: w.failing, sightings: w.seen.map((s: WatchView["sightings"][number]) => ({ ...s, from: fromScene(scene, s) })) }));
}
/** How many sightings an incident has. An open page opens it again at once when this grows. */
export const countSightings = async (db: Pool, incidentId: string): Promise<number> =>
  Number((await db.query("SELECT count(*) AS n FROM raise112.vehicle_sighting s JOIN raise112.vehicle_watch w USING (watch_id) WHERE w.incident_id = $1", [incidentId])).rows[0].n);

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

/** One round over the watches that are due. Several servers may run it: `ask_at` is a lease. */
export async function askWatches(pool: Pool, cfgs: SourceConfigs): Promise<number> {
  const due = (await pool.query(
    `UPDATE raise112.vehicle_watch w SET ask_at = clock_timestamp() + $2 * interval '1 millisecond' FROM raise112.incident i
      WHERE i.incident_id = w.incident_id AND w.watch_id IN (SELECT watch_id FROM raise112.vehicle_watch WHERE ask_at <= clock_timestamp() AND ends_at > clock_timestamp() ORDER BY ask_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING w.watch_id, w.incident_id, w.registration, w.failing, i.received_at`,
    [AT_ONCE, EVERY_MS],
  )).rows;
  const cfg = cfgs.vehicles && { ...cfgs.vehicles, timeoutMs: Math.min(cfgs.vehicles.timeoutMs ?? SOURCE_MS, SOURCE_MS) };
  await Promise.all(due.map(async (w) => {
    const [a] = await askSources({ vehicles: cfg }, ["vehicles"], { incidentId: w.incident_id, at: new Date().toISOString(), category: null, location: null, params: { plate: w.registration } });
    const rows = recordsOf([a], "vehicles");
    // from the call on: a sighting between the call and the watch counts too, an older one says nothing about this crime
    const seen = (rows ?? []).filter((r) => plain(r.data.registration) === w.registration && r.data.seenAt && Date.parse(r.data.seenAt) >= w.received_at.getTime());
    if (!seen.length && w.failing === !rows) return void (rows && (await pool.query("UPDATE raise112.vehicle_watch SET answered_at = clock_timestamp() WHERE watch_id = $1", [w.watch_id])));
    await inTransaction(pool, async (c) => {
      await lock(c, w.incident_id);
      for (const r of seen) {
        const sighting = { seenAt: new Date(r.data.seenAt!).toISOString(), latitude: r.data.latitude ?? null, longitude: r.data.longitude ?? null, confidence: r.confidence };
        const added = await c.query(
          `INSERT INTO raise112.vehicle_sighting (watch_id, seen_at, sighting) SELECT watch_id, $2, $3 FROM raise112.vehicle_watch WHERE watch_id = $1 AND ends_at > clock_timestamp()
           ON CONFLICT DO NOTHING`,
          [w.watch_id, sighting.seenAt, JSON.stringify(sighting)],
        );
        if (added.rowCount) await addUpdate(c, w.incident_id, "VEHICLE", { action: "SEEN", registration: w.registration, seenAt: sighting.seenAt });
      }
      await c.query("UPDATE raise112.vehicle_watch SET failing = $2, answered_at = CASE WHEN $2 THEN answered_at ELSE clock_timestamp() END WHERE watch_id = $1", [w.watch_id, !rows]);
      if (w.failing !== !rows) await c.query("UPDATE raise112.incident SET changed_at = clock_timestamp() WHERE incident_id = $1", [w.incident_id]);
    });
  }));
  return due.length;
}
