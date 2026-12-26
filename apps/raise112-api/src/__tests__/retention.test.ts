// RAISE-112 P11: what is deleted after the set periods, and what never is. The service works with its restricted login here.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import type { SourceConfigs } from "@puda/api-integrations";
import { buildRaiseApp } from "../app";
import { inTransaction } from "../db";
import { DAY } from "../geo/repeats";
import { saveIncident } from "../incidents";
import { makePacks } from "../investigation/pack";
import { askForPack } from "../investigation/ask";
import { applyRetention } from "../retention";
import { askWatches } from "../vehicle/watch";

const AREA = "ts.com_demo";
const login = `r112_test_${randomBytes(6).toString("hex")}`;
let owner: pg.Pool;
let pool: pg.Pool; // raise112_runtime, as in production
let app: FastifyInstance;
let vehicle: Record<string, unknown>;
const cfgs: SourceConfigs = { vehicles: { baseUrl: "http://localhost", key: "s".repeat(40), mode: "simulator", fetchImpl: (async () => Response.json({ source: "vehicles", records: [{ id: "V", recordTime: new Date().toISOString(), confidence: 0.9, data: vehicle }] })) as typeof fetch } };
const call = async (method: "GET" | "POST", url: string, role: string, body?: object) => {
  const token = await mintTestAccessToken({ audience: "raise112", sub: `u-${role}`, username: role, roles: [role], tenant: "telangana-police", nodes: [AREA] });
  const r = await app.inject({ method, url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` }, ...(body ? { payload: body } : {}) });
  return { status: r.statusCode, body: r.json() };
};
let n = 0;
const incident = async () => (await saveIncident(pool, { source: "112", sourceRef: `T-${++n}`, sourceVersion: 1, areaPath: AREA, receivedAt: new Date(Date.now() - 200 * DAY).toISOString(), data: { place: { text: "Demo", latitude: 17.44, longitude: 78.45, accuracyM: 40 } as never } })).incidentId;
const close = (id: string) => owner.query("INSERT INTO raise112.incident_feedback (incident_id, answers, user_id, role_key) VALUES ($1, '{}', 's', 'supervisor')", [id]);
const watch = async (id: string, endedDays: number, seen: number[], registration = "TS09XX4587") => {
  const w = (await owner.query("INSERT INTO raise112.vehicle_watch (incident_id, registration, reason, user_id, role_key, ends_at) VALUES ($1, $2, 'Seen near', 'u', 'supervisor', clock_timestamp() - $3 * interval '1 day') RETURNING watch_id", [id, registration, endedDays])).rows[0].watch_id as string;
  const times = seen.map((d) => new Date(Date.now() - d * DAY).toISOString());
  for (const seenAt of times) {
    await owner.query("INSERT INTO raise112.vehicle_sighting (watch_id, seen_at, sighting) VALUES ($1, $2, $3)", [w, seenAt, JSON.stringify({ seenAt, latitude: 17.45, longitude: 78.45, confidence: 1 })]);
    await owner.query("INSERT INTO raise112.incident_update (incident_id, kind, body) VALUES ($1, 'VEHICLE', $2)", [id, JSON.stringify({ action: "SEEN", registration, seenAt })]);
  }
  return { w, times };
};
const advice = async (id: string, days: number, decided?: "ACCEPT" | "REJECT") => {
  const a = (await owner.query("INSERT INTO raise112.patrol_advice (incident_id, user_id, advice, at) VALUES ($1, 'd', '{}', clock_timestamp() - $2 * interval '1 day') RETURNING advice_id", [id, days])).rows[0].advice_id as string;
  if (decided) await owner.query("INSERT INTO raise112.patrol_decision (advice_id, slot, action, chosen_unit, user_id) VALUES ($1, 'MAIN', $2, $3, 'd')", [a, decided, decided === "REJECT" ? null : "U1"]);
  return a;
};
const advices = async () => (await owner.query("SELECT advice_id FROM raise112.patrol_advice")).rows.map((x) => x.advice_id).sort();
const sightings = async () => (await owner.query("SELECT seen_at FROM raise112.vehicle_sighting ORDER BY seen_at")).rows.map((x) => x.seen_at.toISOString());
const all = async () => { let sum = 0; for (let k; (k = await applyRetention(pool, 2)); ) sum += k; return sum; };

beforeAll(async () => {
  await ensureTestPlatformKey();
  process.env.RATE_LIMIT_MAX = process.env.RATE_LIMIT_MUTATION_MAX = "100000";
  owner = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL });
  await owner.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'raise112_runtime') THEN CREATE ROLE raise112_runtime NOLOGIN; END IF; END $$");
  await owner.query(readFileSync(path.resolve(__dirname, "../../migrations-grants/grants.sql"), "utf8"));
  const once = randomBytes(16).toString("hex"); // for this run only
  await owner.query(`CREATE ROLE ${login} LOGIN PASSWORD '${once}' IN ROLE raise112_runtime`);
  const url = new URL(process.env.RAISE112_DATABASE_URL!);
  [url.username, url.password] = [login, once];
  pool = new pg.Pool({ connectionString: url.href });
  app = await buildRaiseApp({ pool, sources: cfgs, logger: false });
});
afterAll(async () => { await app.close(); await pool.end(); await owner.query(`DROP ROLE ${login}`); await owner.end(); });
beforeEach(async () => {
  await owner.query("DELETE FROM raise112.incident");
  await owner.query("DELETE FROM raise112.retention_version WHERE version > 1");
  await owner.query("UPDATE raise112.retention_version SET created_at = clock_timestamp() - interval '10 days'");
});

it("suggestions nobody acted on go after 30 days; those with a decision, and any of an open incident, stay", async () => {
  const [closed, open] = [await incident(), await incident()];
  await advice(closed, 31);
  await advice(closed, 40);
  await advice(closed, 50);
  const stay = [await advice(closed, 29), await advice(closed, 100, "ACCEPT"), await advice(closed, 100, "REJECT"), await advice(open, 100)];
  await close(closed);
  expect(await all()).toBe(3);
  expect(await advices()).toEqual(stay.sort());
  const audit = (await owner.query("SELECT detail FROM raise112.audit_event WHERE action = 'RETENTION_APPLIED' ORDER BY position DESC LIMIT 1")).rows[0].detail;
  expect(audit).toEqual({ suggestions: 1, sightings: 0, incidents: [closed] });
  expect(await applyRetention(pool)).toBe(0);
});

it("sightings go 90 days after the watch ended, also from the timeline and the packs; used ones stay everywhere", async () => {
  const id = await incident();
  const { w, times } = await watch(id, 91, [93, 92.5, 92]);
  await watch(id, 89, [91], "TS10YY1111");
  const used = await call("POST", `incidents/${id}/watches/${w}/used`, "supervisor", { seenAt: times[1], used: true });
  expect(used.status).toBe(200);
  for (const u of [true, false]) expect((await call("POST", `incidents/${id}/watches/${w}/used`, "supervisor", { seenAt: times[0], used: u })).status).toBe(200); // a mark taken back does not keep it
  await inTransaction(pool, (c) => askForPack(c, id, "u"));
  await owner.query("UPDATE raise112.incident SET ai_state = 'DONE' WHERE incident_id = $1", [id]);
  expect(await makePacks(pool, {}, null)).toBe(1);
  // what a search for the number in the call found: the same sightings, written in India time by the source
  const found = (registration: string, seenAt: string) => ({ id: "V", registration, colour: "white", seenAt, recordTime: seenAt, from: { distanceM: 10, direction: "N" }, confidence: 1 });
  const inIndia = new Date(Date.parse(times[0]) + 5.5 * 3_600_000).toISOString().replace("Z", "456+05:30"); // and finer than a watch keeps it
  await owner.query("UPDATE raise112.investigation_pack SET content = content || $2 WHERE incident_id = $1", [id, JSON.stringify({ vehicles: { total: 3, vehicles: [found("TS09XX4587", inIndia), found("TS09XX4587", times[1]), found("TS77ZZ4587", times[0])] } })]);
  expect(await all()).toBe(0); // open: nothing goes
  await close(id);
  expect(await all()).toBe(2);
  expect(await sightings()).toHaveLength(2);
  expect(await sightings()).toContain(times[1]);
  const lines = (await owner.query("SELECT body FROM raise112.incident_update WHERE incident_id = $1 AND kind = 'VEHICLE' ORDER BY update_id", [id])).rows.map((x) => `${x.body.action} ${x.body.registration}`);
  expect(lines).toEqual(["SEEN TS09XX4587", "SEEN TS10YY1111", "USED TS09XX4587"]);
  const { content } = (await owner.query("SELECT content FROM raise112.investigation_pack WHERE incident_id = $1", [id])).rows[0];
  expect(content.watches.map((x: { registration: string; sightings: { seenAt: string }[] }) => [x.registration, x.sightings.length]).sort()).toEqual([["TS09XX4587", 1], ["TS10YY1111", 1]]);
  expect(content.vehicles).toEqual({ total: 3, vehicles: [{ ...found("TS09XX4587", inIndia), seenAt: null, recordTime: null, from: null, removed: true }, found("TS09XX4587", times[1]), found("TS77ZZ4587", times[0])] });
  delete content.vehicles; // another vehicle seen at that time stays
  expect(JSON.stringify(content)).not.toContain(times[0]);
  expect(JSON.stringify(content)).not.toContain(times[2]);
  expect(JSON.stringify(content)).toContain(times[1]);
  expect(content.timeline.map((x: { kind: string }) => x.kind)).toContain("VEHICLE");
  expect(content.missing.length).toBeGreaterThan(0); // the rest of the pack is untouched
});

it("the pack keeps what another watch, or another incident, still holds", async () => {
  const [a, b] = [await incident(), await incident()];
  const first = await watch(a, 100, [101]);
  const seenAt = first.times[0];
  const again = await watch(a, 95, [], "TS09XX4587");
  await owner.query("INSERT INTO raise112.vehicle_sighting (watch_id, seen_at, sighting, used_by, used_at) VALUES ($1, $2, '{}', 'u', clock_timestamp())", [again.w, seenAt]);
  await watch(b, 100, [102], "TS10YY1111");
  const vehicles = { vehicles: [{ registration: "TS09XX4587", seenAt, recordTime: seenAt, from: null }] };
  for (const id of [a, b]) {
    await owner.query("INSERT INTO raise112.investigation_pack (incident_id, asked_by, make_at, made_at, content) VALUES ($1, 'u', NULL, clock_timestamp(), $2)", [id, JSON.stringify({ watches: [], timeline: [], vehicles })]);
    await close(id);
  }
  expect(await all()).toBe(2); // one of each, in one round
  for (const id of [a, b]) expect((await owner.query("SELECT content->'vehicles' AS v FROM raise112.investigation_pack WHERE incident_id = $1", [id])).rows[0].v).toEqual(vehicles);
});

it("two servers that delete at the same moment leave no copy behind", async () => {
  const id = await incident();
  const { times } = await watch(id, 100, [101]);
  const second = await watch(id, 95, []);
  await owner.query("INSERT INTO raise112.vehicle_sighting (watch_id, seen_at, sighting) VALUES ($1, $2, '{}')", [second.w, times[0]]);
  await close(id);
  const [c, d] = [await owner.connect(), await owner.connect()];
  try {
    await c.query("BEGIN");
    expect((await c.query("SELECT sightings FROM raise112.apply_retention(1)")).rows[0].sightings).toBe(1);
    await d.query("BEGIN");
    const other = d.query("SELECT sightings FROM raise112.apply_retention(1)");
    await new Promise((r) => setTimeout(r, 200));
    await c.query("COMMIT");
    expect((await other).rows[0].sightings).toBe(1);
    await d.query("COMMIT");
  } finally { c.release(); d.release(); }
  expect(await sightings()).toEqual([]);
  expect((await owner.query("SELECT 1 FROM raise112.incident_update WHERE incident_id = $1 AND kind = 'VEHICLE'", [id])).rowCount).toBe(0);
});

it("many kept sightings do not slow the deletion down", async () => {
  await owner.query(`WITH i AS (INSERT INTO raise112.incident (incident_id, source, source_ref, source_version, area_path, received_at, data) SELECT gen_random_uuid(), '112', 'S-' || g, 1, '${AREA}', clock_timestamp(), '{}' FROM generate_series(1, 200) g RETURNING incident_id),
      f AS (INSERT INTO raise112.incident_feedback (incident_id, answers, user_id, role_key) SELECT incident_id, '{}', 's', 'supervisor' FROM i),
      w AS (INSERT INTO raise112.vehicle_watch (incident_id, registration, reason, user_id, role_key, ends_at) SELECT incident_id, 'TS09XX4587', 'x', 'u', 'supervisor', clock_timestamp() - interval '100 days' FROM i RETURNING watch_id, incident_id),
      p AS (INSERT INTO raise112.investigation_pack (incident_id, asked_by, make_at, made_at, content) SELECT incident_id, 'u', NULL, clock_timestamp(), jsonb_build_object('timeline', '[]'::jsonb, 'watches', jsonb_build_array(jsonb_build_object('watchId', watch_id, 'sightings', '[{"seenAt":"2026-01-01T00:00:00Z"},{"seenAt":"2026-01-02T00:00:00Z"}]'::jsonb))) FROM w)
      INSERT INTO raise112.vehicle_sighting (watch_id, seen_at, sighting, used_by, used_at) SELECT w.watch_id, clock_timestamp() - g * interval '1 minute', '{}', CASE WHEN g > 1 THEN 'u' END, CASE WHEN g > 1 THEN clock_timestamp() END FROM w, generate_series(1, 300) g`);
  await owner.query("ANALYZE raise112.vehicle_sighting");
  // counted, not timed: a busy machine is slow with the right search too
  const [gone, read] = await inTransaction(pool, async (c) => [
    (await c.query("SELECT sightings FROM raise112.apply_retention(500)")).rows[0].sightings,
    Number((await c.query("SELECT seq_tup_read + idx_tup_fetch AS n FROM pg_stat_xact_user_tables WHERE relname = 'vehicle_sighting'")).rows[0].n),
  ]);
  expect(gone).toBe(200);
  expect(read).toBeGreaterThan(200);
  expect(read).toBeLessThan(600_000); // 60,000 are kept: a few looks through them, not one for each pack
}, 30_000);

it("a decision saved while the deletion waits keeps its suggestion", async () => {
  const id = await incident();
  const a = await advice(id, 40);
  await close(id);
  const [c, d] = [await owner.connect(), await owner.connect()];
  try {
    // a decision is on its way when the deletion comes by
    await c.query("BEGIN; SET LOCAL lock_timeout = 0");
    await d.query("BEGIN");
    await d.query("LOCK TABLE raise112.patrol_decision IN SHARE ROW EXCLUSIVE MODE");
    await d.query("INSERT INTO raise112.patrol_decision (advice_id, slot, action, user_id) VALUES ($1, 'MAIN', 'REJECT', 'd')", [a]);
    const gone = c.query("SELECT advices FROM raise112.apply_retention(10)"); // the suggestion is held by the decision being saved
    await new Promise((r) => setTimeout(r, 200));
    await d.query("COMMIT");
    expect((await gone).rows[0].advices).toBe(0);
    await c.query("COMMIT");
  } finally { c.release(); d.release(); }
  expect(await advices()).toEqual([a]);
});

it("a pack that cannot be read holds up nothing", async () => {
  for (const content of [() => ({ watches: null, timeline: "x" }), (watchId: string) => ({ watches: [{ watchId, sightings: "x" }], timeline: [] }),
    (_: string, kept: string) => ({ watches: [{ watchId: kept, sightings: [{ seenAt: "soon" }] }], timeline: [] }), (_: string, _k: string, seenAt: string) => ({ watches: [{ watchId: "none", sightings: [{ seenAt }] }], timeline: [] }),
    () => ({ watches: [], timeline: [{ kind: "VEHICLE", body: { action: "SEEN", registration: "TS10YY1111", seenAt: "never" } }], vehicles: { vehicles: [{ registration: "TS09XX4587", seenAt: "5 o'clock-ish" }, "x"] } })]) {
    const id = await incident();
    const { w } = await watch(id, 100, [101]);
    const other = await watch(id, 1, [2], "TS10YY1111"); // this one stays, so there is something to compare with
    await owner.query("INSERT INTO raise112.investigation_pack (incident_id, asked_by, make_at, made_at, content) VALUES ($1, 'u', NULL, clock_timestamp(), $2)", [id, JSON.stringify(content(w, other.w, other.times[0]))]);
    await close(id);
    expect(await all()).toBe(1);
  }
});

it("a mark can be taken back, also after closing; both are on record and only those who may watch can do it", async () => {
  const id = await incident();
  const { w, times } = await watch(id, 100, [101]);
  await close(id);
  const mark = (used: boolean, role = "investigating_officer", seenAt = times[0]) => call("POST", `incidents/${id}/watches/${w}/used`, role, { seenAt, used });
  await owner.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) VALUES ($1, 'u-investigating_officer', 'investigating_officer', 's')", [id]);
  expect([(await mark(true)).status, (await mark(true)).status]).toEqual([200, 200]);
  expect(await all()).toBe(0);
  expect([(await mark(false, "command_centre")).status, (await mark(false, "supervisor", "2026-01-01T00:00:00.000Z")).status, (await mark(false, "supervisor", "x")).status, (await mark(true, "supervisor", "2026-02-30T00:00:00.000Z")).status, (await mark(true, "supervisor", "0000-01-01T00:00:00.000Z")).status]).toEqual([403, 409, 400, 409, 409]);
  const page = await call("POST", `incidents/${id}/view`, "supervisor", {});
  expect(page.body.watches[0].sightings).toMatchObject([{ seenAt: times[0], used: true }]);
  expect((await mark(false)).status).toBe(200);
  expect((await owner.query("SELECT action FROM raise112.audit_event WHERE entity_id = $1 AND action LIKE 'SIGHTING%' AND outcome = 'ALLOWED' ORDER BY position", [id])).rows.map((x) => x.action)).toEqual(["SIGHTING_USED", "SIGHTING_UNUSED"]);
  expect(await all()).toBe(1);
  expect((await owner.query("SELECT 1 FROM raise112.incident_update WHERE incident_id = $1 AND kind = 'VEHICLE'", [id])).rowCount).toBe(0); // nor do the marks tell of it
  expect((await mark(true)).body.error.code).toBe("NO_SIGHTING");
});

it("only an administrator changes the periods; a longer one counts at once, a shorter one after a day", async () => {
  const id = await incident();
  await advice(id, 20);
  await close(id);
  const set = (body: object, role = "administrator") => call("POST", "retention", role, { basedOn: 1, adviceDays: 10, sightingDays: 90, reason: "Order of the department", ...body });
  for (const role of ["supervisor", "command_centre", "dispatcher"]) expect([(await set({}, role)).status, (await call("GET", "retention", role)).status]).toEqual([403, 403]);
  for (const bad of [{ adviceDays: 6 }, { sightingDays: 3651 }, { adviceDays: 7.5 }, { reason: "--------" }]) expect((await set(bad)).status).toBe(400);
  expect((await set({})).body).toEqual({ version: 2 });
  expect((await set({})).status).toBe(409);
  expect((await call("GET", "retention", "administrator")).body.versions).toMatchObject([{ version: 2, adviceDays: 10, by: "u-administrator" }, { version: 1, adviceDays: 30, sightingDays: 90 }]);
  expect((await owner.query("SELECT count(*)::int AS n FROM raise112.audit_event WHERE action = 'RETENTION_VIEW' AND outcome = 'ALLOWED' AND actor_id = 'u-administrator'")).rows[0].n).toBe(1);
  expect(await all()).toBe(0); // the 30 days still count today
  await owner.query("UPDATE raise112.retention_version SET created_at = clock_timestamp() - interval '25 hours' WHERE version = 2");
  expect((await set({ basedOn: 2, adviceDays: 25 })).status).toBe(201);
  expect(await all()).toBe(0); // longer again: at once
  await owner.query("DELETE FROM raise112.retention_version WHERE version = 3");
  expect(await all()).toBe(1);
});

it("the service's own login cannot delete these records in any other way", async () => {
  const id = await incident();
  await watch(id, 1, [2]);
  for (const table of ["patrol_advice", "patrol_decision", "vehicle_sighting", "vehicle_watch", "incident_update", "investigation_pack", "retention_version"]) await expect(pool.query(`DELETE FROM raise112.${table}`)).rejects.toThrow(/permission denied/);
  await expect(pool.query("INSERT INTO raise112.retention_version (version, advice_days, sighting_days, reason, created_by, created_at) VALUES (9, 7, 7, 'x', 'x', '2020-01-01')")).rejects.toThrow(/permission denied/);
  await expect(pool.query("UPDATE raise112.vehicle_watch SET registration = 'X'")).rejects.toThrow(/permission denied/);
  await expect(pool.query("UPDATE raise112.retention_version SET advice_days = 7")).rejects.toThrow(/permission denied/);
});

it("with that login a place that comes later is added to a sighting", async () => {
  const { incidentId: id } = await saveIncident(pool, { source: "112", sourceRef: `T-${++n}`, sourceVersion: 1, areaPath: AREA, receivedAt: new Date(Date.now() - 60_000).toISOString(), data: {} });
  expect((await call("POST", `incidents/${id}/watches`, "supervisor", { registration: "TS09XX4587", reason: "Seen near the scene" })).status).toBe(201);
  const seenAt = new Date(Date.now() - 1000).toISOString();
  vehicle = { registration: "TS09XX4587", type: "car", colour: "black", seenAt };
  await askWatches(pool, cfgs);
  vehicle = { ...vehicle, latitude: 17.45, longitude: 78.45 };
  await owner.query("UPDATE raise112.vehicle_watch SET ask_at = clock_timestamp()");
  await askWatches(pool, cfgs);
  expect((await owner.query("SELECT sighting FROM raise112.vehicle_sighting")).rows).toMatchObject([{ sighting: { latitude: 17.45 } }]);
});
