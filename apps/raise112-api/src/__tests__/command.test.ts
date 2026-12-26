// RAISE-112 P11: the command centre's map and its emerging hotspots, against numbers worked out by hand. Real Postgres.
import path from "node:path";
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import { SOURCE_IDS, type SourceConfigs } from "@puda/api-integrations";
import { buildCity, offset, RISING } from "../../../raise112-simulator/src/data";
import { buildSimulator } from "../../../raise112-simulator/src/server";
import { RAISE_ROLES } from "../access";
import { buildRaiseApp } from "../app";
import { findHotspots, HotspotFinder, levelOf, type Event, type Records } from "../command/hotspots";
import { commandMap, MOST_SHOWN } from "../command/map";
import { inTransaction } from "../db";
import { DAY } from "../geo/repeats";
import { saveIncident } from "../incidents";
import { rankOf, type Band } from "../risk/score";
import { startWatch } from "../vehicle/watch";
import { readRoads } from "../routing/roads";

const NOW = Date.now();
const SPOT = { latitude: 17.44, longitude: 78.45 };
let n = 0;
const ev = (days: number, x: Partial<Event> & { m?: number; deg?: number } = {}): Event => {
  const { m = 0, deg = 0, ...rest } = x;
  return { id: `e${String(++n).padStart(4, "0")}`, at: NOW - days * DAY, ...offset(SPOT, m, deg), category: "robbery", mo: [], ...rest };
};
/** `recent` in the last 14 days, `earlier` in the 84 days before, all within 60 m of each other */
const some = (recent: number, earlier: number, x: Parameters<typeof ev>[1] = {}) => [...Array.from({ length: recent }, (_, i) => ev(1 + i, { m: i * 5, ...x })), ...Array.from({ length: earlier }, (_, i) => ev(20 + (i * 70) / Math.max(1, earlier), { m: i * 5, ...x }))];
const records = (events: Event[], pastDays = 84): Records => ({ events, pastDays });
const only = (events: Event[], pastDays?: number) => findHotspots({ calls: records(events, pastDays), firs: null }, NOW);

describe("levels, worked out by hand (AC-HOT-1, AC-HOT-2)", () => {
  it("compares 14 days with the usual 14 days of the past, and gives no percentage below 3 earlier", () => {
    // 12 in 84 days make 2 in 14 days; 6 is three times that: +200 %
    expect(levelOf(6, 12, 84)).toEqual({ recent: 6, earlier: 12, usual: 2, percent: 200 });
    // the department's example: +210 % is 3.1 times the usual
    expect(levelOf(31, 60, 84)).toEqual({ recent: 31, earlier: 60, usual: 10, percent: 210 });
    expect(levelOf(5, 3, 84)).toEqual({ recent: 5, earlier: 3, usual: 0.5, percent: 900 });
    expect(levelOf(5, 2, 84)).toEqual({ recent: 5, earlier: 2, usual: 0.3, percent: null });
    expect(levelOf(5, 0, 84)).toEqual({ recent: 5, earlier: 0, usual: 0, percent: null });
    // only 42 days are known: 6 in 42 days are 2 in 14
    expect(levelOf(3, 6, 42)).toEqual({ recent: 3, earlier: 6, usual: 2, percent: 50 });
  });
});

describe("which places are flagged", () => {
  it("a rise is, an even past is not, however many there are", () => {
    const [h, ...none] = only(some(10, 6));
    expect(none).toEqual([]);
    expect(h).toMatchObject({ strength: "CLEAR", radiusM: 500, calls: { recent: 10, earlier: 6, usual: 1, percent: 900 }, firs: null });
    expect(only(some(5, 30))).toEqual([]);
    expect(only(some(20, 120))).toEqual([]);
    expect(only(some(2, 0))).toEqual([]); // two are no rise
  });
  it("many calls about one event are one event", () => {
    const crash = Array.from({ length: 8 }, (_, i) => ev(2 + i / 1440, { m: i * 20 }));
    expect(only(crash)).toEqual([]);
    const [h] = only([...some(5, 0), ...crash]);
    expect(h.calls!.recent).toBe(5);
  });
  it("nor do callers who ring for hours, or who name one event differently, make a rise", () => {
    const ring = (count: number, everyMin: number, kinds = ["robbery"]) => Array.from({ length: count }, (_, i) => ev(3 - (i * everyMin) / 1440, { m: i, category: kinds[i % kinds.length] }));
    expect(only(ring(20, 5))).toEqual([]);
    expect(only(ring(12, 14))).toEqual([]);
    expect(only(ring(6, 60))).toEqual([]); // six events, but all in one evening
    const five = ["robbery", "stalking", "murder", "chain_snatching", "suspicious_person"];
    expect(only(ring(5, 1, five))).toEqual([]);
    expect(only([...ring(5, 1, five), ev(9), ev(6)])).toEqual([]); // three events, not seven
    expect(only([ev(9), ev(7), ev(6), ev(4)])).toHaveLength(1);
    const [h] = only([...ring(5, 1, five), ev(9), ev(7), ev(6), ev(5)]);
    expect([h.calls!.recent, h.categories.reduce((n, c) => n + c.calls, 0)]).toEqual([5, 5]); // the kinds add up to the whole
    expect(only([...Array.from({ length: 40 }, (_, i) => ev(5 - (i * 14) / 1440)), ev(9), ev(1)])[0].calls!.recent).toBe(6); // an event lasts three hours at most
  });
  it("the event that an area is drawn around is no sign by itself", () => {
    // 3 recent, none before: chance for the other two is (1/7)² = 2 %, not (1/7)³ = 0.3 %
    expect(only(some(3, 0))).toEqual([]);
    // 4 recent: (1/7)³ = 0.29 %, below 1 %
    expect(only(some(4, 0))).toHaveLength(1);
  });
  it("many places tried find more by luck: then it is an early sign only", () => {
    const far = Array.from({ length: 24 }, (_, i) => some(3, 18, { m: 3000 + i * 1200, deg: 90 })).flat();
    expect(only(some(5, 0))[0].strength).toBe("CLEAR"); // (1/7)⁴ = 0.04 %, five places tried: 0.2 % is asked
    const both = only([...some(5, 0), ...far]);
    expect(both.map((h) => h.strength)).toEqual(["EARLY"]); // 29 tried: now 0.034 % is asked
  });
  it("calls and FIRs are never added up, and each is judged by itself", () => {
    const [h] = findHotspots({ calls: records(some(10, 6)), firs: records(some(3, 18)) }, NOW);
    expect([h.calls!.recent, h.firs!.recent, h.firs!.percent]).toEqual([10, 3, 0]);
    expect(h.signals.every((s) => s.source === "calls")).toBe(true);
    expect(h.categories).toEqual([{ category: "robbery", calls: 10, firs: 3 }]);
    expect(findHotspots({ calls: records(some(2, 0)), firs: records(some(2, 0)) }, NOW)).toEqual([]);
  });
  it("women's safety, suspicious activity and one method stand out where the whole does not rise", () => {
    const calm = some(6, 40, { category: "robbery" });
    expect(only(calm)).toEqual([]);
    const kinds = (x: Event[]) => only([...calm, ...x])[0]?.signals.map((s) => s.kind);
    expect(kinds([...some(3, 0, { category: "stalking" }), ...some(2, 0, { category: "eve_teasing" })])).toEqual(["WOMEN"]);
    expect(kinds(some(5, 0, { category: "suspicious_person" }))).toEqual(["SUSPICIOUS"]);
    const [h] = only([...calm, ...some(5, 0, { mo: ["asks for directions"] }).map((e) => ({ ...e, at: e.at - DAY / 2 }))]);
    expect(h.signals).toMatchObject([{ kind: "MO", mo: "asks for directions", recent: 5, earlier: 0, percent: null }]);
  });
  it("500 m are the limit, and places closer than 1 km are told once", () => {
    expect(only([...some(3, 0), ev(2, { m: 700 })])).toEqual([]);
    expect(only([...some(3, 0), ev(2, { m: 480 })])).toHaveLength(1);
    expect(only([...some(6, 0), ...some(5, 0, { m: 900 })])).toHaveLength(1);
    expect(only([...some(6, 0), ...some(5, 0, { m: 1100 })])).toHaveLength(2);
  });
  it("a past of under four weeks is no level", () => {
    expect(only(some(10, 6), 27)).toEqual([]);
    expect(only(some(10, 6), 28)).toHaveLength(1);
  });
  it("vehicle checks are suggested only where vehicles play a part", () => {
    expect(only(some(6, 0, { category: "stalking" }))[0].suggest).toEqual(["PATROL", "CAMERAS"]);
    expect(only(some(6, 0, { category: "stalking", mo: ["two on a motorcycle"] }))[0].suggest).toEqual(["PATROL", "CAMERAS", "VEHICLE_CHECK"]);
    expect(only(some(6, 0, { category: "chain_snatching" }))[0].suggest).toContain("VEHICLE_CHECK");
  });
  it("what a later caller knew of the same event is not lost", () => {
    // five events; each is rung in first without a kind, two minutes later with one
    const two = (category: string, first = "other", mo: string[] = []) => only(Array.from({ length: 5 }, (_, i) => [ev(2 + i, { category: first }), ev(2 + i - 2 / 1440, { m: 5, category, mo })]).flat())[0];
    const h = two("chain_snatching", "other", ["two on a motorcycle"]);
    expect(h.categories).toEqual([{ category: "chain_snatching", calls: 5, firs: 0 }]);
    expect([h.calls!.recent, h.suggest]).toEqual([5, ["PATROL", "CAMERAS", "VEHICLE_CHECK"]]);
    expect(two("stalking").categories).toEqual([{ category: "stalking", calls: 5, firs: 0 }]);
    // of two known kinds the first counts, and vehicles are still checked for the second
    const both = two("robbery", "stalking");
    expect([both.categories, both.suggest.includes("VEHICLE_CHECK")]).toEqual([[{ category: "stalking", calls: 5, firs: 0 }], true]);
    // callers of one kind: the method told by the second counts too
    expect(two("stalking", "stalking", ["two on a motorcycle"]).signals.some((s) => s.kind === "MO" && s.recent === 5)).toBe(true);
  });
});

const KEY = "s".repeat(40);
const ZONE = "ts.com_demo.zon_1";
const PS1 = `${ZONE}.sdv_11.ps_01`;
const OTHER = "ts.com_demo.zon_2.sdv_21.ps_05";
let pool: pg.Pool;
let app: FastifyInstance;
let rows: Record<string, unknown[]>;
let down: Set<string>;
let asked: { id: string; body: { location: { radiusM: number } | null; params?: Record<string, string> } }[];
const cfgs: SourceConfigs = Object.fromEntries(SOURCE_IDS.map((id) => [id, {
  baseUrl: "http://localhost", key: KEY, mode: "simulator" as const, timeoutMs: 500,
  fetchImpl: (async (_u: string, i: RequestInit) => {
    asked.push({ id, body: JSON.parse(String(i.body)) });
    return down.has(id) ? new Response("", { status: 503 }) : Response.json({ source: id, records: rows[id] ?? [] });
  }) as typeof fetch,
}]));
const rec = (id: string, m: number, data: object, ageMs = 0) => ({ id, recordTime: new Date(Date.now() - ageMs).toISOString(), confidence: 1, data: { ...offset(SPOT, m, 90), ...data } });
const roads = readRoads(path.resolve(__dirname, "../../data/roads-hyderabad.json.gz"));
const call = async (path: string, body: object | null, role: string, nodes = [ZONE], roles = [role]) => {
  const token = await mintTestAccessToken({ audience: "raise112", sub: `u-${role}`, username: role, roles, tenant: "telangana-police", nodes });
  const r = await app.inject({ method: body ? "POST" : "GET", url: `/api/v1/command/${path}`, headers: { authorization: `Bearer ${token}` }, ...(body ? { payload: body } : {}) });
  return { status: r.statusCode, headers: r.headers, body: r.json() };
};
let refs = 0;
const incident = async (o: { area?: string; band?: Band; category?: string; hoursAgo?: number; m?: number; place?: object } = {}) => {
  const { incidentId: id } = await saveIncident(pool, { source: "112", sourceRef: `C-${++refs}`, sourceVersion: 1, areaPath: o.area ?? PS1, receivedAt: new Date(Date.now() - (o.hoursAgo ?? 0.1) * 3_600_000).toISOString(), data: { callerPhone: "+91 00000 12345", transcript: "Secret words", place: { text: "Demo Market", ...offset(SPOT, o.m ?? 0, 0), accuracyM: 40, ...o.place } } }, async (c, x) => {
    await c.query("INSERT INTO raise112.incident_category (incident_id, source_version, category, origin) VALUES ($1, 1, $2, 'RULES')", [x, o.category ?? "robbery"]);
  });
  await pool.query("UPDATE raise112.incident SET risk_rank = $2 WHERE incident_id = $1", [id, rankOf(o.band ?? "GREEN")]);
  return id;
};
const ids = (r: { body: { incidents: { incidentId: string }[] } }) => r.body.incidents.map((i) => i.incidentId);

beforeAll(async () => {
  await ensureTestPlatformKey();
  process.env.RATE_LIMIT_MAX = process.env.RATE_LIMIT_MUTATION_MAX = "100000";
  pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL });
  app = await buildRaiseApp({ pool, sources: cfgs, roads, logger: false });
});
afterAll(async () => { await app.close(); await pool.end(); });
beforeEach(async () => {
  [rows, down, asked] = [{}, new Set(), []];
  await pool.query("DELETE FROM raise112.incident");
});

describe("the map (AC-CMD-1)", () => {
  it("only the command centre and supervisors, and never beyond their posting", async () => {
    const [mine, other] = [await incident(), await incident({ area: OTHER })];
    for (const role of RAISE_ROLES) {
      const yes = ["supervisor", "command_centre"].includes(role);
      const got = await Promise.all([call("map", { hours: 24 }, role), call("hotspots", {}, role), call("roads", null, role)]);
      expect([role, got.map((g) => g.status)]).toEqual([role, yes ? [200, 200, 200] : [403, 403, 403]]);
      if (yes) expect(ids(got[0] as never)).toEqual([mine]);
    }
    expect(ids(await call("map", { hours: 24 }, "command_centre", ["ts.com_demo"]))).toEqual(expect.arrayContaining([mine, other]));
    expect((await call("map", { hours: 24, area: PS1 }, "command_centre")).body.incidents).toHaveLength(1);
    for (const area of ["ts", "ts.com_demo", OTHER, "ts.com_demo.zon_1x", "ts.com_demo.zon_10.ps_1"]) for (const what of ["map", "hotspots"]) expect([area, what, (await call(what, { ...(what === "map" ? { hours: 24 } : {}), area }, "command_centre")).status]).toEqual([area, what, 403]);
    const denied = await pool.query("SELECT detail FROM raise112.audit_event WHERE action = 'COMMAND_MAP' AND outcome = 'DENIED' AND actor_id = 'u-command_centre'");
    expect(denied.rows.map((x) => x.detail.area)).toContain(OTHER);
    // no posting, no map; another role beside it widens nothing, nor does work assigned elsewhere
    await pool.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) VALUES ($1, 'u-command_centre', 'investigating_officer', 's')", [other]);
    expect((await call("map", { hours: 24 }, "command_centre", [])).status).toBeGreaterThanOrEqual(401);
    expect(ids(await call("map", { hours: 24 }, "command_centre", [ZONE], ["command_centre", "investigating_officer", "administrator"]))).toEqual([mine]);
  });
  it("filters by station, kind, colour and period, and by all of them together", async () => {
    const a = await incident({ band: "RED", category: "chain_snatching", hoursAgo: 0.5 });
    const b = await incident({ band: "ORANGE", hoursAgo: 5 });
    const c = await incident({ band: "RED", hoursAgo: 50, area: `${ZONE}.sdv_12.ps_03` });
    const get = async (f: object) => ids(await call("map", { hours: 720, ...f }, "supervisor"));
    expect(await get({})).toEqual([a, c, b]); // Red first, then the newest
    expect(await get({ hours: 1 })).toEqual([a]);
    expect(await get({ hours: 24 })).toEqual([a, b]);
    expect(await get({ category: "robbery" })).toEqual([c, b]);
    expect(await get({ bands: ["RED"] })).toEqual([a, c]);
    expect(await get({ bands: ["ORANGE", "GREEN"] })).toEqual([b]);
    expect(await get({ area: `${ZONE}.sdv_12` })).toEqual([c]);
    expect(await get({ area: PS1, bands: ["RED"], category: "robbery" })).toEqual([]);
    expect((await call("map", { hours: 720 }, "supervisor")).body.areas).toEqual([PS1, `${ZONE}.sdv_12.ps_03`]);
    const unscored = await incident({ category: "murder" });
    await pool.query("UPDATE raise112.incident SET risk_rank = 0 WHERE incident_id = $1", [unscored]);
    expect(await get({ bands: ["RED"] })).toEqual([a, c, unscored]); // no choice of colours hides it
    expect(await get({ bands: ["RED"], area: `${ZONE}.sdv_12` })).toEqual([c]);
    expect((await call("map", { hours: 720, bands: ["RED"] }, "supervisor")).body.counts).toEqual({ RED: 2, ORANGE: 1, YELLOW: 0, GREEN: 0, NONE: 1 });
    expect((await call("map", { hours: 24, category: "robbery", area: PS1 }, "supervisor", [ZONE, OTHER])).body.counts).toEqual({ RED: 0, ORANGE: 1, YELLOW: 0, GREEN: 0, NONE: 0 });
    expect((await call("map", { hours: 720, area: `${ZONE}.sdv_12` }, "supervisor")).body.counts).toEqual({ RED: 1, ORANGE: 0, YELLOW: 0, GREEN: 0, NONE: 0 });
    // the officer's correction counts, not what the machine said
    await pool.query("INSERT INTO raise112.incident_category (incident_id, source_version, category, origin, decided_by) VALUES ($1, 1, 'stalking', 'CALL_TAKER', 'ct')", [a]);
    expect([await get({ category: "chain_snatching" }), await get({ category: "stalking" })]).toEqual([[], [a]]);
    for (const bad of [{ hours: 5 }, {}, { hours: 24, bands: [] }, { hours: 24, category: "x" }, { hours: 24, area: "ts' OR 1=1" }]) expect((await call("map", bad, "supervisor")).status).toBe(400);
  });
  it("tells place, kind, colour and state, and nothing of the caller", async () => {
    const id = await incident({ band: "RED" });
    const waits = (await call("map", { hours: 24 }, "command_centre")).body;
    expect(waits.incidents).toMatchObject([{ incidentId: id, category: "robbery", band: "RED", state: "NO_UNIT", unit: null, place: { text: "Demo Market" }, areaPath: PS1 }]);
    expect(JSON.stringify(waits)).not.toMatch(/12345|Secret/);
    const adviceId = (await pool.query("INSERT INTO raise112.patrol_advice (incident_id, user_id, advice) VALUES ($1, 'd', $2) RETURNING advice_id", [id, JSON.stringify({ units: [{ id: "U1", callSign: "Demo 1" }] })])).rows[0].advice_id;
    await pool.query("INSERT INTO raise112.patrol_decision (advice_id, slot, action, suggested_unit, chosen_unit, user_id) VALUES ($1, 'MAIN', 'ACCEPT', 'U1', 'U1', 'd')", [adviceId]);
    expect((await call("map", { hours: 24 }, "command_centre")).body.incidents[0]).toMatchObject({ state: "UNIT", unit: "Demo 1" });
    await pool.query("INSERT INTO raise112.incident_feedback (incident_id, answers, user_id, role_key) VALUES ($1, '{}', 's', 'supervisor')", [id]);
    expect((await call("map", { hours: 24 }, "command_centre")).body.incidents[0].state).toBe("CLOSED");
    const audit = (await pool.query("SELECT detail FROM raise112.audit_event WHERE action = 'COMMAND_MAP' AND outcome = 'ALLOWED' ORDER BY position DESC LIMIT 1")).rows[0].detail;
    expect(audit).toEqual({ hours: 24, count: 1 });
  });
  it("units and cameras within 3 km of the incidents shown, old positions left out and faulty cameras told", async () => {
    await incident();
    rows = {
      units: [rec("U1", 2900, { callSign: "Near", type: "car", status: "free" }), rec("U2", 3100, { callSign: "Far", type: "car", status: "free" }), rec("U3", 100, { callSign: "Old", type: "car", status: "busy" }, 6 * 60_000)],
      cameras: [rec("K1", 100, { name: "a", working: true, kind: "anpr" }), rec("K2", 200, { name: "b", working: false }), rec("K3", 3200, { name: "c", working: true })],
    };
    const { around } = (await call("map", { hours: 24 }, "command_centre")).body;
    expect(around.units).toMatchObject({ status: "ok", outOfDate: 1, list: [{ callSign: "Near", free: true }] });
    expect(around.cameras).toMatchObject({ total: 2, working: 1, list: [{ id: "K1", anpr: true }, { id: "K2", working: false }] });
    down = new Set(["units"]);
    expect((await call("map", { hours: 24 }, "command_centre")).body.around.units).toMatchObject({ status: "unavailable", list: [] });
    asked = [];
    expect((await call("map", { hours: 24, bands: ["RED"] }, "command_centre")).body.around).toBeNull(); // nothing shown, nobody asked
    expect(asked).toEqual([]);
    await incident({ m: 110_000 });
    const both = (await call("map", { hours: 24 }, "command_centre")).body.around;
    expect([asked.length, both.left, both.units.list.length, both.cameras.total]).toEqual([4, 0, 0, 2]); // each group is asked about, each camera counted once
    expect(asked.every((a) => a.body.location!.radiusM === 9000)).toBe(true);
    for (let i = 2; i <= 9; i++) await incident({ m: i * 20_000 });
    expect((await call("map", { hours: 24 }, "command_centre")).body.around.left).toBe(2); // ten places, eight are asked about
  });
  it("where an answer about cameras is too big it is asked for in smaller circles", async () => {
    await incident();
    await incident({ m: 4000 });
    const radii: number[] = [];
    const some = { ...cfgs, cameras: { ...cfgs.cameras!, fetchImpl: (async (_u: string, i: RequestInit) => {
      const { radiusM, latitude } = JSON.parse(String(i.body)).location;
      radii.push(radiusM);
      return radiusM > 6000 ? new Response("x".repeat(3 * 1024 * 1024)) : Response.json({ source: "cameras", records: [rec(`K${latitude}`, 100, { name: "a", working: true }), rec("both", 200, { name: "b", working: true })] });
    }) as typeof fetch } } as SourceConfigs;
    const m = await commandMap(pool, some, { userId: "c", roles: ["command_centre"], scope: [ZONE] }, { hours: 24 });
    expect(radii).toEqual([9000, 5000, 5000]);
    expect(m.around!.cameras).toMatchObject({ status: "ok", total: 3 });
    expect(m.around!.units.status).toBe("ok");
  });
  it("many cameras and incidents do not hold up the service", async () => {
    await inTransaction(pool, (c) => c.query("INSERT INTO raise112.incident (incident_id, source, source_ref, source_version, area_path, received_at, data, risk_rank) SELECT gen_random_uuid(), '112', 'M-' || g, 1, $1, clock_timestamp(), jsonb_build_object('place', jsonb_build_object('latitude', 17.44 + g * 0.0001, 'longitude', 78.45)), 4 FROM generate_series(1, 300) g", [PS1]));
    rows = { cameras: Array.from({ length: 9000 }, (_, i) => rec(`K${i}`, i % 2500, { name: "a", working: true })) };
    let [longest, last] = [0, performance.now()];
    const beat = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 5);
    const { around } = (await call("map", { hours: 24 }, "command_centre")).body;
    clearInterval(beat);
    expect(around.cameras.total).toBe(9000);
    expect(longest).toBeLessThan(500);
  });
  it("when the units around one of several places are not known, no number is given for the whole", async () => {
    await incident();
    await incident({ m: 110_000 });
    const some = { ...cfgs, units: { ...cfgs.units!, fetchImpl: (async (_u: string, i: RequestInit) => (JSON.parse(String(i.body)).location.latitude > 18 ? new Response("", { status: 503 }) : Response.json({ source: "units", records: [rec("U1", 100, { callSign: "Near", type: "car", status: "free" })] }))) as typeof fetch } } as SourceConfigs;
    const m = await commandMap(pool, some, { userId: "c", roles: ["command_centre"], scope: [ZONE] }, { hours: 24 });
    expect(m.around!.units).toMatchObject({ status: "unavailable", list: [] });
    expect(m.around!.cameras.status).toBe("ok");
  });
  it("an incident without a place is listed all the same, and the newest reading of a watched vehicle has its place", async () => {
    const id = await incident({ place: { latitude: 0, longitude: 0 } });
    await startWatch(pool, { userId: "s", roles: ["supervisor"], scope: [ZONE] }, "supervisor", id, "TS09XX4587", "Seen near the scene");
    const w = (await pool.query("SELECT watch_id FROM raise112.vehicle_watch WHERE incident_id = $1", [id])).rows[0].watch_id;
    for (const [min, lat] of [[5, 17.41], [1, 17.42]]) await pool.query("INSERT INTO raise112.vehicle_sighting (watch_id, seen_at, sighting) VALUES ($1, clock_timestamp() - $2 * interval '1 minute', $3)", [w, min, JSON.stringify({ latitude: lat, longitude: 78.4 })]);
    await pool.query("INSERT INTO raise112.vehicle_sighting (watch_id, seen_at, sighting) VALUES ($1, clock_timestamp(), $2)", [w, JSON.stringify({ latitude: 17.43, longitude: null })]); // half a place is none
    const m = (await call("map", { hours: 24 }, "command_centre")).body;
    expect([ids({ body: m }), m.readings]).toMatchObject([[id], [{ registration: "TS09XX4587", latitude: 17.42 }]]);
    expect(m.readings).toHaveLength(1);
    expect((await pool.query("SELECT detail FROM raise112.audit_event WHERE action = 'COMMAND_MAP' ORDER BY position DESC LIMIT 1")).rows[0].detail.sightings_of).toEqual([id]);
  });
  it("shows the most urgent when there are too many, and says so", async () => {
    await inTransaction(pool, (c) => c.query("INSERT INTO raise112.incident (incident_id, source, source_ref, source_version, area_path, received_at, data, risk_rank) SELECT gen_random_uuid(), '112', 'M-' || g, 1, $1, clock_timestamp() - g * interval '1 second', '{}', 1 FROM generate_series(1, $2::int) g", [PS1, MOST_SHOWN]));
    expect((await call("map", { hours: 24 }, "command_centre")).body.more).toBe(false);
    const red = await incident({ band: "RED", hoursAgo: 20 });
    const { more, incidents } = (await call("map", { hours: 24 }, "command_centre")).body;
    expect([more, incidents.length, incidents[0].incidentId]).toEqual([true, MOST_SHOWN, red]);
    // calls without a score keep their places in a full list: after Red and Orange, before the rest
    const orange = await incident({ band: "ORANGE", hoursAgo: 20 });
    await pool.query("INSERT INTO raise112.incident (incident_id, source, source_ref, source_version, area_path, received_at, data) SELECT gen_random_uuid(), '112', 'U-' || g, 1, $1, clock_timestamp() - interval '1 hour', '{}' FROM generate_series(1, 120) g", [PS1]);
    const full = (await call("map", { hours: 24 }, "command_centre")).body;
    const bands = full.incidents.map((i: { band: string | null }) => i.band);
    expect([full.more, bands.length, full.incidents[1].incidentId]).toEqual([true, MOST_SHOWN, orange]);
    expect([bands.slice(2, 102).every((b: string | null) => b === null), bands[102]]).toEqual([true, "GREEN"]);
    // a kind leaves out those whose kind is not known, and says how many
    expect((await call("map", { hours: 24, category: "robbery" }, "command_centre")).body.withoutKind).toBe(MOST_SHOWN + 120);
    expect((await call("map", { hours: 24, category: "robbery", area: `${ZONE}.sdv_12` }, "command_centre")).body.withoutKind).toBe(0);
    expect(full.withoutKind).toBe(0);
  });
  it("draws its roads from our own map", async () => {
    const { body, headers } = await call("roads", null, "command_centre");
    expect([body.box, body.lines.length > 5000, headers["cache-control"]]).toEqual([[17.36, 78.36, 17.52, 78.54], true, "private, max-age=86400"]);
    expect(body.lines.every((l: number[]) => l[0] <= 3 && l.length >= 5 && l.length % 2 === 1)).toBe(true);
  });
});

describe("hotspots over the sources", () => {
  const recordsAt = (count: number, from: number, station: string | undefined, m = 0, extra: object = {}) => Array.from({ length: count }, (_, i) => rec(`${station}-${from}-${m}-${i}`, m + i * 5, { category: "stalking", ...(station ? { stationPath: station } : {}), ...extra }, (from + i) * DAY));
  const old = (station: string) => rec(`old-${station}`, 9000, { category: "robbery", stationPath: station }, 97 * DAY);
  it("counts only the officer's own area, though the source sends more; records without a station are told", async () => {
    await app.close();
    app = await buildRaiseApp({ pool, sources: cfgs, roads, logger: false }); // nothing kept from the tests above
    rows = { calls112: [old(PS1), ...recordsAt(6, 1, PS1), ...recordsAt(8, 1, OTHER, 5000), ...recordsAt(9, 1, undefined, 8000)] };
    const h = (await call("hotspots", {}, "command_centre")).body;
    expect(h.hotspots).toMatchObject([{ calls: { recent: 6, earlier: 0, percent: null }, firs: null, categories: [{ category: "stalking", calls: 6 }] }]);
    expect(h.sources).toMatchObject([{ source: "calls112", status: "ok", counted: 7, unplaced: 9 }, { source: "cctns", status: "TOO_SHORT" }]);
    expect(asked.every((a) => a.body.location === null && a.body.params!.area === ZONE)).toBe(true);
    expect(h.hotspots[0].roads.length).toBeGreaterThan(0);
    // kept for five minutes for this area only
    const n = asked.length;
    await call("hotspots", {}, "supervisor");
    expect(asked).toHaveLength(n);
    expect((await call("hotspots", {}, "command_centre", ["ts.com_demo.zon_2"])).body.hotspots).toEqual([]); // its records may only start here
    rows.calls112.push(rec("far-back", 9000, { category: "robbery", stationPath: OTHER }, 200 * DAY));
    const quiet = await new HotspotFinder(cfgs, null).find(["ts.com_demo.zon_2"]); // a quiet station with older records is one where a rise shows most
    expect(quiet.hotspots).toMatchObject([{ calls: { recent: 8, earlier: 0 } }]);
    expect(quiet.sources[0]).toMatchObject({ status: "ok", pastDays: 84 });
    expect((await call("hotspots", { area: `${ZONE}.sdv_12` }, "command_centre")).body.hotspots).toEqual([]);
  });
  it("a few quiet days at the start do not shorten the past; records that only start later do", async () => {
    const first = (days: number) => rec("first", 9000, { category: "robbery", stationPath: PS1 }, days * DAY);
    const past = async () => (await new HotspotFinder(cfgs, null).find([ZONE])).sources[0];
    for (const [days, pastDays, status] of [[97.5, 84, "ok"], [91.5, 84, "ok"], [90.5, 76, "ok"], [42.5, 28, "ok"], [41.5, 27, "TOO_SHORT"]] as const) {
      rows = { calls112: [first(days), ...recordsAt(3, 1, PS1)] };
      expect(await past()).toMatchObject({ pastDays, status });
    }
    rows.calls112.push(rec("older", 9000, { category: "robbery", stationPath: PS1 }, 150 * DAY));
    expect(await past()).toMatchObject({ pastDays: 84, status: "ok" });
  });
  /** a source that keeps to the times asked for */
  const timely = (all: { recordTime: string }[], x: { failBefore?: number } = {}) => ({ calls112: { baseUrl: "http://localhost", key: KEY, mode: "simulator" as const, fetchImpl: (async (_u: string, i: RequestInit) => {
    const { since, until } = JSON.parse(String(i.body)).params;
    if (x.failBefore && Date.parse(since) < x.failBefore) return new Response("", { status: 503 });
    return Response.json({ source: "calls112", records: all.filter((r) => r.recordTime >= since && r.recordTime < until) });
  }) as typeof fetch } }) as SourceConfigs;
  it("a busy area is read in parts, and one with too many records is told apart from silence", async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => rec(`m${i}`, (i * 7919) % 9000, { category: "robbery", stationPath: PS1, mo: ["asks for directions"], latitude: SPOT.latitude + ((i * 6007) % 9000) / 111_320 }, ((i * 98) / n) * DAY)); // over 9 by 9 km
    const busy = many(40_000);
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 5);
    const h = await new HotspotFinder(timely(busy), null).find([ZONE]);
    clearInterval(beat);
    expect(h.sources[0]).toMatchObject({ status: "ok", pastDays: 84 });
    expect(h.sources[0].counted).toBeGreaterThan(39_900);
    expect(longest).toBeLessThan(1000); // the others' calls are not held up
    expect((await new HotspotFinder(timely(many(70_000)), null).find([ZONE])).sources[0].status).toBe("TOO_MANY");
  }, 20_000);
  it("the past is as long as the records, not as the crimes they tell of; when that cannot be found out, the source is not known", async () => {
    const crime = { firNo: "1", precision: "exact", category: "robbery", stationPath: PS1 };
    rows = { cctns: [rec("late", 9000, { ...crime, occurredAt: new Date(Date.now() - 95 * DAY).toISOString() }, 4 * DAY), ...recordsAt(5, 0, PS1, 0, crime)] };
    expect((await new HotspotFinder(cfgs, null).find([ZONE])).sources[1].status).toBe("TOO_SHORT");
    const young = [rec("first", 9000, { category: "robbery", stationPath: PS1 }, 45 * DAY), ...recordsAt(6, 1, PS1)];
    expect((await new HotspotFinder(timely(young), null).find([ZONE])).sources[0]).toMatchObject({ status: "ok", pastDays: 31 });
    expect((await new HotspotFinder(timely(young, { failBefore: Date.now() - 99 * DAY }), null).find([ZONE])).sources[0]).toMatchObject({ status: "unavailable", pastDays: 0 });
  });
  it("an officer with many postings gets the same answer about how far the records go back", async () => {
    const posts = Array.from({ length: 12 }, (_, i) => `ts.com_demo.zon_${i + 1}`);
    const young = [rec("first", 9000, { category: "robbery", stationPath: PS1 }, 45 * DAY), ...recordsAt(6, 1, PS1)];
    expect((await new HotspotFinder(timely(young), null).find(posts)).sources[0]).toMatchObject({ status: "ok", pastDays: 31 });
  });
  it("records from elsewhere prove nothing about this area, one old record is enough, and unreadable ones count once", async () => {
    // a source that keeps neither to the area nor to the times
    const heap = Array.from({ length: 63_000 }, (_, i) => rec(`x${i}`, 0, { category: "robbery", stationPath: OTHER }, 200 * DAY));
    const here = [rec("first", 9000, { category: "robbery", stationPath: PS1 }, 45 * DAY), ...recordsAt(6, 1, PS1)];
    let questions = 0;
    const from = (all: object[]) => ({ calls112: { baseUrl: "http://localhost", key: KEY, mode: "simulator" as const, fetchImpl: (async () => { const at = (questions++ % 7) * 9000; return Response.json({ source: "calls112", records: [...all, { id: "bad" }, ...heap.slice(at, at + 9000)] }); }) as typeof fetch } }) as SourceConfigs;
    const h = await new HotspotFinder(from(here), null).find([ZONE]);
    expect(h.sources[0]).toMatchObject({ status: "ok", pastDays: 31, rejected: 1 });
    questions = 0;
    const posts = Array.from({ length: 12 }, (_, i) => `ts.com_demo.zon_${i + 1}`);
    const old = timely([...here, rec("old", 9000, { category: "robbery", stationPath: PS1 }, 120 * DAY)]);
    const counted = { calls112: { ...old.calls112!, fetchImpl: ((u: string, i: RequestInit) => { questions++; return (old.calls112!.fetchImpl as unknown as (u: string, i: RequestInit) => Promise<Response>)(u, i); }) as unknown as typeof fetch } } as SourceConfigs;
    expect((await new HotspotFinder(counted, null).find(posts)).sources[0]).toMatchObject({ status: "ok", pastDays: 84 });
    expect(questions).toBeLessThan(12 * 7 + 8); // looking back stops at the first
  }, 20_000);
  it("a silent source is told, the other still counts, and it is asked again soon", async () => {
    rows = { calls112: [old(PS1), ...recordsAt(6, 1, PS1)] };
    down = new Set(["cctns"]);
    const finder = new HotspotFinder(cfgs, null);
    const h = await finder.find([ZONE], NOW + 1000);
    expect([h.sources[1].status, h.hotspots[0].firs, h.hotspots.length]).toEqual(["unavailable", null, 1]);
    down = new Set();
    const n = asked.length;
    await finder.find([ZONE], NOW + 15_000);
    expect(asked).toHaveLength(n);
    await finder.find([ZONE], NOW + 25_000);
    expect(asked.length).toBeGreaterThan(n);
  });
  it("an FIR counts on the day of the crime, and one known only by its station has no place", async () => {
    const fir = (x: object) => ({ firNo: "1", precision: "exact", ...x });
    rows = { cctns: [rec("o", 9000, fir({ category: "robbery", stationPath: PS1 }), 97 * DAY),
      ...recordsAt(6, 1, PS1, 0, fir({ occurredAt: new Date(Date.now() - 40 * DAY).toISOString() })), ...recordsAt(6, 1, PS1, 3000, fir({ precision: "station" }))] };
    const h = await new HotspotFinder(cfgs, null).find([ZONE]);
    expect([h.hotspots, h.sources[1].unplaced]).toEqual([[], 6]);
  });
  it("finds the made-up rise of the demo city, and nothing in the rest of it", async () => {
    const sim = buildSimulator({ key: KEY });
    await sim.ready();
    const over = Object.fromEntries(SOURCE_IDS.map((id) => [id, { baseUrl: "http://localhost", key: KEY, mode: "simulator" as const, fetchImpl: (async (u: string, i: RequestInit) => { const r = await sim.inject({ method: "POST", url: new URL(u).pathname, headers: i.headers as Record<string, string>, payload: String(i.body) }); return new Response(r.payload, { status: r.statusCode }); }) as typeof fetch }])) as SourceConfigs;
    const h = await new HotspotFinder(over, roads).find(["ts.com_demo"]);
    expect(h.hotspots).toHaveLength(1);
    const [x] = h.hotspots;
    expect(Math.hypot(x.latitude - RISING.latitude, x.longitude - RISING.longitude)).toBeLessThan(0.005);
    expect(x).toMatchObject({ strength: "CLEAR", suggest: ["PATROL", "CAMERAS", "VEHICLE_CHECK"] });
    expect([x.calls!.recent >= 10, x.firs!.recent >= 2, x.calls!.percent! > 200]).toEqual([true, true, true]);
    expect(buildCity().calls112.every((r) => r.data.stationPath)).toBe(true);
    await sim.close();
  });
});
