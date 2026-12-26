// The investigation pack (FR-PACK): made by itself for every Red incident, or when an officer asks. A snapshot of what the
// sources said at that moment. A source without an answer is listed as missing (AC-PACK-2), never left out in silence.
// It tells how many suspect leads there are and names nobody: names are shown only against a reason, each time (AC-07-5).
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { SourceConfigs } from "@puda/api-integrations";
import { logWarn } from "@puda/api-core";
import { writeAudit } from "../audit";
import { inTransaction } from "../db";
import { findNearby, type Nearby } from "../geo/nearby";
import { DAY } from "../geo/repeats";
import type { Caller } from "../incidents";
import { findCameras, type CameraLead } from "../leads/cameras";
import { findSuspects, LEAD_NOTICE } from "../leads/suspects";
import { categoryOf, methods, pointOf, SIMILAR_DAYS, SIMILAR_M, standing, VEHICLE_TYPES, vehicleKind, type Subject } from "../risk/findings";
import { readScores, type ScoreView } from "../risk/store";
import type { RoadMap } from "../routing/roads";
import { findRoutes, type EscapeRoutes } from "../routing/routes";
import { COLOURS } from "../understanding/lexicon";
import { addUpdate, readKnown, readTimeline, type TimelineEntry } from "../understanding/store";
import { findVehicles, type Vehicles } from "../vehicle/search";
import { readWatches, type WatchView } from "../vehicle/watch";
import { askForPack, holdOpen } from "./ask";
import { suggestTasks } from "./tasks";

const CAMERAS_LISTED = 10;
const LEASE_S = 20;
/** Time for the AI to read the call first: a pack made before that knows less. */
const AI_WAIT_S = 8;
export const PARTS = ["similar", "leads", "cameras", "routes", "vehicles"] as const;
export type PackPart = (typeof PARTS)[number];
/** SILENT: the source did not answer. The others say what the call would have to tell first. */
export type Missing = { part: PackPart; source: string | null; why: "SILENT" | "PARTLY" | "NO_PLACE" | "ROUGH" | "TOO_LITTLE" | "NO_NUMBER" | "NO_MAP" | "TOO_MANY" };

export interface PackContent {
  /** a mark of what was known: when that of the incident now is another, a newer pack would say more */
  about: string;
  summary: { category: string | null; receivedAt: string; place: Subject["place"] | null; facts: { name: string; value: string; status: string }[]; methods: string[]; risk: Pick<ScoreView, "score" | "band" | "inUse" | "confidenceBand"> | null };
  timeline: TimelineEntry[];
  similar: Pick<Nearby, "items" | "itemsTotal" | "mos" | "repeats" | "filter"> | null;
  leads: { total: number; released: number; notice: string } | null;
  cameras: { listed: CameraLead[]; total: number; footage: { from: string; to: string } } | null;
  routes: Pick<EscapeRoutes, "routes" | "confidence" | "because" | "map"> | null;
  vehicles: Pick<Vehicles, "asked" | "total" | "vehicles"> & { retrievedAt: string } | null;
  watches: WatchView[];
  missing: Missing[];
}

export const packAbout = (s: Subject): string => createHash("sha256").update(JSON.stringify([categoryOf(s), [...standing(s.known)].sort(), pointOf(s), s.place?.accuracyM ?? null, s.place?.text ?? null])).digest("hex").slice(0, 16);

export async function readSubject(db: Pool | PoolClient, id: string): Promise<Subject | null> {
  const i = (await db.query("SELECT source_ref, received_at, data->'place' AS place FROM raise112.incident WHERE incident_id = $1", [id])).rows[0];
  if (!i) return null;
  return { incidentId: id, sourceRef: i.source_ref, receivedAt: i.received_at.getTime(), place: i.place ?? undefined, known: (await readKnown(db, [id])).get(id)! };
}

export async function makeContent(pool: Pool, cfgs: SourceConfigs, roads: RoadMap | null, s: Subject): Promise<PackContent> {
  const f = standing(s.known);
  const missing: Missing[] = [];
  const lacks = (part: PackPart, why: Missing["why"], source: string | null = null) => { if (!missing.some((m) => m.part === part && m.why === why && m.source === source)) missing.push({ part, source, why }); };
  const heard = (part: PackPart, a: { source?: string; status: string; rejected: number }, source: string) => {
    if (a.status !== "ok") lacks(part, "SILENT", source);
    else if (a.rejected > 0) lacks(part, "PARTLY", source); // some records could not be read
    return a.status === "ok";
  };
  const last4 = /(\d{4})$/.exec(f.get("vehicle_number") ?? "")?.[1];
  const colour = f.get("vehicle_colour");
  const type = VEHICLE_TYPES.find((v) => v === vehicleKind(f.get("vehicle_type") ?? ""));
  const at = pointOf(s);
  const category = categoryOf(s);
  const [near, suspects, cameras, vehicles, scores, timeline, watches] = await Promise.all([
    at && category ? findNearby(cfgs, s, { radiusM: SIMILAR_M, from: s.receivedAt - SIMILAR_DAYS * DAY, to: s.receivedAt, category, mo: null }) : null,
    findSuspects(cfgs, s),
    findCameras(cfgs, s, undefined, roads),
    last4 ? findVehicles(cfgs, s, { last4, ...(colour && Object.hasOwn(COLOURS, colour) ? { colour } : {}), ...(type ? { type } : {}) }) : null,
    readScores(pool, [s.incidentId]), readTimeline(pool, s.incidentId), readWatches(pool, s.incidentId, at),
  ]);
  const routes = findRoutes(roads, s, undefined);

  let similar: PackContent["similar"] = null;
  if (!at) lacks("similar", "NO_PLACE");
  else if (!near) lacks("similar", "TOO_LITTLE"); // without a kind of crime every crime nearby would count as similar
  else if (near.place.use === "NONE") lacks("similar", "NO_PLACE");
  else {
    const told = (["calls112", "cctns"] as const).filter((id) => heard("similar", near.sources.find((x) => x.source === id) ?? { status: "unavailable", rejected: 0 }, id));
    if (near.place.accuracyM === null || near.place.accuracyM >= SIMILAR_M) lacks("similar", "ROUGH");
    else if (told.length) similar = { items: near.items, itemsTotal: near.itemsTotal, mos: near.mos, repeats: near.repeats, filter: near.filter };
  }
  if (suspects.state !== "OK") lacks("leads", suspects.state);
  const leadsTold = suspects.state === "OK" && heard("leads", suspects.source!, "offenders");
  if (cameras.state !== "OK") lacks("cameras", cameras.state);
  const camerasTold = cameras.state === "OK" && heard("cameras", cameras.source!, "cameras");
  if (camerasTold && cameras.wayStatus && cameras.wayStatus !== "ok") lacks("cameras", "PARTLY", "cameras"); // those on the way out are not known
  if (routes.state !== "OK") lacks("routes", routes.state);
  if (!vehicles) lacks("vehicles", "NO_NUMBER");
  const vehiclesTold = !!vehicles && heard("vehicles", vehicles.source, "vehicles");
  if (vehiclesTold && vehicles.state === "TOO_MANY") lacks("vehicles", "TOO_MANY");
  const score = scores.get(s.incidentId);
  return {
    about: packAbout(s),
    summary: {
      category: s.known.category?.category ?? null, receivedAt: new Date(s.receivedAt).toISOString(), place: s.place ?? null, methods: methods(f),
      facts: s.known.facts.filter((x) => x.status !== "REMOVED").map(({ name, value, status }) => ({ name, value, status })),
      risk: score ? { score: score.score, band: score.band, inUse: score.inUse, confidenceBand: score.confidenceBand } : null,
    },
    timeline, similar,
    leads: leadsTold ? { total: suspects.total, released: suspects.released, notice: LEAD_NOTICE } : null,
    cameras: camerasTold ? { listed: cameras.cameras.slice(0, CAMERAS_LISTED), total: cameras.total, footage: cameras.footage } : null,
    routes: routes.state === "OK" ? { routes: routes.routes, confidence: routes.confidence, because: routes.because, map: routes.map } : null,
    vehicles: vehiclesTold && vehicles.state === "OK" ? { asked: vehicles.asked, total: vehicles.total, vehicles: vehicles.vehicles, retrievedAt: vehicles.source.retrievedAt } : null,
    watches, missing,
  };
}

/** Makes the packs that wait: what an officer asked for first, then the newest calls. `make_at` is a lease: when a server stops half way, another takes over after it. */
export async function makePacks(pool: Pool, cfgs: SourceConfigs, roads: RoadMap | null, batch = 12): Promise<number> {
  const due = await pool.query(
    `UPDATE raise112.investigation_pack SET make_at = clock_timestamp() + $2 * interval '1 second' * LEAST(attempts + 1, 15), attempts = attempts + 1
      WHERE pack_id = ANY(ARRAY(SELECT p.pack_id FROM raise112.investigation_pack p JOIN raise112.incident i USING (incident_id)
                         WHERE p.make_at <= clock_timestamp() AND (p.asked_by IS NOT NULL OR i.ai_state NOT IN ('PENDING', 'RUNNING') OR p.asked_at < clock_timestamp() - $3 * interval '1 second')
                         ORDER BY p.attempts > 2, p.asked_by IS NULL, i.received_at DESC LIMIT $1 FOR UPDATE OF p SKIP LOCKED))
      RETURNING pack_id, incident_id, asked_by`,
    [batch, LEASE_S, AI_WAIT_S],
  );
  await Promise.all(due.rows.map(async (x) => {
    try {
      const s = await readSubject(pool, x.incident_id);
      if (!s) return;
      const content = await makeContent(pool, cfgs, roads, s);
      await inTransaction(pool, async (c) => {
        const open = await holdOpen(c, x.incident_id);
        const saved = await c.query("UPDATE raise112.investigation_pack SET made_at = clock_timestamp(), content = $2, make_at = NULL WHERE pack_id = $1 AND made_at IS NULL", [x.pack_id, JSON.stringify(content)]);
        if (!saved.rowCount) return; // another server was faster
        const tasks = open ? await suggestTasks(c, x.incident_id, content) : 0; // closed meanwhile: nobody could decide on them
        await addUpdate(c, x.incident_id, "PACK", { missing: [...new Set(content.missing.map((m) => m.part))], tasks });
        await writeAudit(c, { actorId: x.asked_by ?? "system", roles: [], action: "PACK_MADE", entityType: "incident", entityId: x.incident_id, outcome: "ALLOWED", detail: { pack: x.pack_id, missing: content.missing.map((m) => `${m.part}:${m.why}`), tasks } });
      });
    } catch (e) {
      // a short fault is over soon, and the pack is due within 30 s; the lease is for a server that stopped
      await pool.query("UPDATE raise112.investigation_pack SET make_at = clock_timestamp() + interval '2 seconds' WHERE pack_id = $1 AND made_at IS NULL AND attempts <= 3", [x.pack_id]).catch(() => undefined);
      logWarn("investigation pack not made, will try again", { code: (e as { code?: string }).code ?? (e as Error).name }); // never the message: it can repeat the data
    }
  }));
  return due.rows.length;
}

export interface PackView { packId: string; askedAt: string; auto: boolean; madeAt: string | null; content: PackContent | null }
/** The newest finished pack, and whether another is being made. */
export async function readPack(pool: Pool, incidentId: string): Promise<{ pack: PackView | null; making: boolean }> {
  const r = await pool.query("SELECT * FROM raise112.investigation_pack WHERE incident_id = $1 ORDER BY made_at DESC NULLS FIRST LIMIT 2", [incidentId]);
  const x = r.rows.find((y) => y.made_at);
  return { making: r.rows.some((y) => !y.made_at), pack: x ? { packId: x.pack_id, askedAt: x.asked_at.toISOString(), auto: x.asked_by === null, madeAt: x.made_at.toISOString(), content: x.content } : null };
}

/** An officer asks for a pack, or for a newer one. */
export async function requestPack(pool: Pool, who: Caller, incidentId: string): Promise<"OK" | "MAKING" | "CLOSED"> {
  return inTransaction(pool, async (c) => {
    if (!(await holdOpen(c, incidentId))) return "CLOSED";
    if (!(await askForPack(c, incidentId, who.userId))) return "MAKING";
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "PACK_ASKED", entityType: "incident", entityId: incidentId, outcome: "ALLOWED" });
    return "OK";
  });
}
