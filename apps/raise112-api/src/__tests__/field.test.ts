// RAISE-112 P08: likely routes (FR-ROUTE), patrol units (FR-PATROL), vehicles and watches (FR-10, FR-VEH). Times are worked out
// by hand on a small drawn map; the real road map is checked at the end. Real Postgres; sources answer over the real contract.
import path from "node:path";
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import { SOURCE_IDS, type SourceConfigs } from "@puda/api-integrations";
import { buildSimulator } from "../../../raise112-simulator/src/server";
import { offset } from "../../../raise112-simulator/src/data";
import { RAISE_ROLES } from "../access";
import { buildRaiseApp } from "../app";
import { metresBetween } from "../geo/repeats";
import { saveIncident } from "../incidents";
import { findCameras } from "../leads/cameras";
import { advise, type Advice } from "../patrol/advice";
import type { Subject } from "../risk/findings";
import { metresToLine, readRoads, RoadMap, type RoadFile } from "../routing/roads";
import { findRoutes, type EscapeRoutes } from "../routing/routes";
import { plateOf, type Vehicles } from "../vehicle/search";
import { askWatches, startWatches } from "../vehicle/watch";

const AREA = "ts.com_demo";
const SCENE = { latitude: 17.44, longitude: 78.45 };
const NOW = Date.now();
const [PRIMARY, TERTIARY, SMALL] = [2, 4, 6];
/** 30 km/h on a primary road: 1000 m take 120 s. 15 km/h on a small one: 240 s. */
const KM = 120;

/** Junctions at metres east and north of the scene; roads between them, `one` for one-way. */
function draw(at: Record<string, [east: number, north: number]>, roads: [from: string, to: string, cls: number, name: string, one?: 1][]): RoadMap {
  const keys = Object.keys(at);
  const place = (k: string) => { const [e, n] = at[k]; return offset(SCENE, Math.hypot(e, n), (Math.atan2(e, n) * 180) / Math.PI); };
  const names = ["", ...new Set(roads.map((r) => r[3]))];
  const f: RoadFile = {
    source: "drawn", asOf: "2026-12-25T00:00:00Z", box: [17.38, 78.38, 17.5, 78.52], names,
    nodes: keys.flatMap((k) => { const p = place(k); return [Math.round(p.latitude * 1e5), Math.round(p.longitude * 1e5)]; }),
    edges: roads.map(([a, b, cls, name, one]) => [keys.indexOf(a), keys.indexOf(b), Math.round(metresBetween(place(a), place(b))), cls, one ?? 0, names.indexOf(name), []]),
  };
  return new RoadMap(f);
}
// The scene is a crossing of East-West Road and North-South Road. A ring road joins their ends, 5.5 km out.
// East: one-way INTO the scene. A slower way out to the east runs over South Road and Back Road.
const map = draw(
  { o: [0, 0], n1: [0, 1500], n2: [0, 5500], e1: [2000, 0], e2: [5500, 0], s1: [0, -1500], s2: [0, -5500], w1: [-1500, 0], w2: [-5500, 0], b1: [2000, -1500], x: [300, 1500] },
  [
    ["o", "n1", PRIMARY, "North Road"], ["n1", "n2", PRIMARY, "North Road"], ["n1", "x", TERTIARY, "Market Road"],
    ["e1", "o", PRIMARY, "East Road", 1], ["e1", "e2", PRIMARY, "East Road"],
    ["o", "s1", PRIMARY, "South Road"], ["s1", "s2", PRIMARY, "South Road"], ["s1", "b1", PRIMARY, "Back Road"], ["b1", "e1", PRIMARY, "Link Road"],
    ["o", "w1", SMALL, "West Lane"], ["w1", "w2", SMALL, "West Lane"],
  ],
);

type Row = { id: string; recordTime: string; confidence: number; data: Record<string, unknown> };
const at = (east: number, north: number) => offset(SCENE, Math.hypot(east, north), (Math.atan2(east, north) * 180) / Math.PI);
const row = (id: string, east: number, north: number, data: object, ageMs = 0): Row => ({ id, recordTime: new Date(Date.now() - ageMs).toISOString(), confidence: 0.9, data: { ...at(east, north), ...data } });
const unit = (id: string, east: number, north: number, x: object = {}, ageMs = 0) => row(id, east, north, { callSign: `Call ${id}`, type: "car", status: "free", ...x }, ageMs);
const vehicle = (id: string, registration: string, x: object = {}) => row(id, 500, 0, { registration, type: "motorcycle", colour: "black", seenAt: new Date(Date.now() - 1000).toISOString(), ...x });

let pool: pg.Pool;
let app: FastifyInstance;
let data: Record<string, Row[] | "down">;
let asked: { source: string; body: { location: { radiusM: number } | null; params?: Record<string, string> } }[];
const cfgs: SourceConfigs = Object.fromEntries(SOURCE_IDS.map((id) => [id, {
  baseUrl: "http://localhost", key: "k".repeat(40), mode: "simulator" as const, timeoutMs: 500,
  fetchImpl: (async (_u: string, i: RequestInit) => {
    asked.push({ source: id, body: JSON.parse(String(i.body)) });
    return data[id] === "down" ? new Response("", { status: 503 }) : new Response(JSON.stringify({ source: id, records: data[id] ?? [] }));
  }) as typeof fetch,
}]));
const subject = (facts: Record<string, string> = {}, x: { accuracyM?: number | null; category?: string; receivedAt?: number; place?: null } = {}): Subject => ({
  incidentId: "i", sourceRef: "r", receivedAt: x.receivedAt ?? NOW, place: x.place === null ? undefined : { text: "x", ...SCENE, ...(x.accuracyM === null ? {} : { accuracyM: x.accuracyM ?? 40 }) },
  known: { category: { category: x.category ?? "chain_snatching", origin: "RULES" }, facts: Object.entries(facts).map(([name, value]) => ({ name, value, status: "STATED", quote: "x", origin: "RULES" })) },
}) as unknown as Subject;

let refs = 0;
const incident = async (facts: Record<string, string> = {}) => {
  const { incidentId } = await saveIncident(pool, { source: "112", sourceRef: `F-${++refs}`, sourceVersion: 1, areaPath: AREA, receivedAt: new Date(Date.now() - 60_000).toISOString(), data: { place: { text: "Demo Market", ...SCENE, accuracyM: 40 } } }, async (c, id) => {
    await c.query("INSERT INTO raise112.incident_category (incident_id, source_version, category, origin) VALUES ($1, 1, 'chain_snatching', 'RULES')", [id]);
    for (const [name, value] of Object.entries(facts)) await c.query("INSERT INTO raise112.incident_fact (incident_id, name, value, quote, origin) VALUES ($1, $2, $3, 'x', 'RULES')", [id, name, value]);
  });
  await pool.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) SELECT $1, 'user-' || r, r, 'test' FROM unnest($2::text[]) r", [incidentId, ["first_responder", "investigating_officer"]]);
  return incidentId;
};
const call = async (method: "GET" | "POST", id: string, what: string, body: object | undefined, role = "dispatcher", nodes = [AREA]) => {
  const bearer = await mintTestAccessToken({ audience: "raise112", sub: `user-${role}`, username: role, roles: [role], tenant: "telangana-police", nodes });
  const r = await app.inject({ method, url: `/api/v1/incidents/${id}/${what}`, headers: { authorization: `Bearer ${bearer}` }, ...(body ? { payload: body } : {}) });
  return { status: r.statusCode, body: r.json() };
};
const post = (id: string, what: string, body: object = {}, role?: string, nodes?: string[]) => call("POST", id, what, body, role, nodes);
const lastAudit = async () => (await pool.query("SELECT * FROM raise112.audit_event ORDER BY position DESC LIMIT 1")).rows[0];

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL, max: 8 });
  await ensureTestPlatformKey();
  app = await buildRaiseApp({ pool, sources: cfgs, roads: map, logger: false });
});
afterAll(async () => {
  await app?.close();
  await pool?.end();
});
beforeEach(async () => {
  data = {};
  asked = [];
  await pool.query("DELETE FROM raise112.incident");
});

describe("travel times on the drawn map", () => {
  const time = (from: [number, number], to: [number, number]) => { const t = map.snap(at(...to))!; return map.secondsTo(map.snap(at(...from))!, t, map.reach(t, "to")); };
  const near = (s: number, km: number) => expect(Math.abs(s - km * KM)).toBeLessThan(3);
  it("one-way roads count in the direction of travel, both ways round", () => {
    near(time([2000, 0], [0, 0]), 2); // straight in, against nothing
    near(time([0, 0], [2000, 0]), 1.5 + 2 + 1.5); // out by South, Back and Link Road
  });
  it("on one and the same road: ahead is near, behind on a one-way road is the whole way round", () => {
    near(time([1500, 0], [500, 0]), 1);
    near(time([500, 0], [1500, 0]), 0.5 + 5 + 0.5);
    near(time([0, 500], [0, 1000]), 0.5);
    near(time([0, 1000], [0, 500]), 0.5);
  });
  it("small roads are slower, and a place far from any road is on none", () => {
    near(time([-1000, 0], [0, 0]), 2);
    expect(map.snap(at(3000, 3000))).toBeNull();
  });
  it("at a junction one may start on, or come in by, any of its roads", () => {
    // the scene lies on the end of the one-way East Road: a unit just south is there at once, and leaving north does not go round
    near(time([0, -300], [0, 0]), 0.3);
    near(time([0, 0], [0, 300]), 0.3);
    near(time([0, -300], [10, 0]), 0.33); // ten metres up the one-way road: nobody drives round the block for that
    const j = map.at(map.snap(at(0, -1500))!.spots.flatMap((x) => map.ends({ ...x, spots: [x] }, "from")).find((e) => e.seconds < 2)!.node);
    near(map.secondsTo(map.snap(at(0, -1000))!, j, map.reach(j, "to")), 0.5);
  });
  it("the way between a place and its road takes time too, and link roads are slower", () => {
    expect(time([500, 100], [500, 0]) - time([500, 0], [500, 0])).toBeCloseTo(36, 0);
    const link = draw({ o: [0, 0], a: [1000, 0], b: [0, 1000] }, [["o", "a", PRIMARY, "A"], ["o", "b", PRIMARY + 10, "B"]]);
    const run = (p: [number, number]) => { const t = link.snap(at(...p))!; return link.secondsTo(link.snap(at(0, 0))!, t, link.reach(t, "to")); };
    expect(run([0, 900]) / run([900, 0])).toBeCloseTo(1.25, 2);
  });
  it("a corner that no way leads back from is not used", () => {
    const trap = draw({ o: [0, 0], a: [1000, 0], b: [0, 1000], t: [100, 100] }, [["o", "a", PRIMARY, "A"], ["a", "b", PRIMARY, "B"], ["b", "o", PRIMARY, "C"], ["o", "t", SMALL, "Trap", 1]]);
    expect(trap.leg(trap.snap(at(90, 90))!.edge * 2).name).not.toBe("Trap");
  });
});

describe("likely routes (FR-ROUTE)", () => {
  it("first, second and alternative, quickest first, never against a one-way road (AC-ROUTE-1)", () => {
    const r = findRoutes(map, subject(), null);
    // north 5.5 km: 11 min. south the same; east only round by South, Back and Link Road: 8.5 km. West Lane is no main road.
    expect(r.routes.map((x) => [x.rank, x.towards, x.minutes])).toEqual([["FIRST", "N", 11], ["SECOND", "S", 11], ["ALTERNATIVE", "E", 17]]);
    expect(r.routes[2].roads.map((x) => x.name)).toEqual(["South Road", "Back Road", "Link Road", "East Road"]);
    expect(Math.abs(r.routes[2].distanceM - 8500)).toBeLessThan(20);
    expect(r.map).toEqual({ source: "drawn", asOf: "2026-12-25T00:00:00Z" });
  });
  it("junctions to wait at: where named main roads meet, with the soonest they could be there", () => {
    const [n, , e] = findRoutes(map, subject(), null).routes;
    expect(n.stops.map((s) => s.roads)).toEqual([["North Road", "Market Road"]]);
    expect(Math.abs(Date.parse(n.stops[0].soonest) - NOW - 1.5 * KM * 1000)).toBeLessThan(3000);
    expect(e.stops.map((s) => [s.roads, Math.round(s.distanceM / 100) / 10])).toEqual([[["Back Road", "South Road"], 1.5], [["Back Road", "Link Road"], 3.5], [["East Road", "Link Road"], 5]]);
  });
  it("no direction reported: low confidence (AC-ROUTE-2); a direction narrows the routes", () => {
    expect(findRoutes(map, subject(), undefined)).toMatchObject({ direction: null, confidence: "LOW", because: ["NO_DIRECTION"] });
    expect(findRoutes(map, subject({ direction: "towards the flyover" }), undefined).because).toEqual(["NO_DIRECTION"]);
    const east = findRoutes(map, subject({ direction: "east" }), undefined);
    expect([east.direction, east.confidence, east.routes.map((x) => x.towards)]).toEqual(["E", "MEDIUM", ["E"]]);
    expect(findRoutes(map, subject({ direction: "east" }), "N").routes.map((x) => x.towards)).toEqual(["N"]);
    expect(findRoutes(map, subject({ direction: "east" }, { accuracyM: 101 }), undefined)).toMatchObject({ confidence: "LOW", because: ["PLACE_NOT_EXACT"] });
  });
  it("nobody leaves an area by a lane", () => {
    expect(findRoutes(map, subject(), "W").routes).toEqual([]);
  });
  it("an exit is where a road crosses the ring, and none that takes over twice the quickest counts", () => {
    // the northern road goes on beyond the ring; the southern one is a small, slow road up to a main one
    const long = draw({ o: [0, 0], a: [0, 5100], b: [0, 6300], s: [0, -4500], t: [0, -5600] }, [["o", "a", PRIMARY, "A"], ["a", "b", PRIMARY, "B"], ["o", "s", 7, "Slow"], ["s", "t", PRIMARY, "T"]]);
    expect(findRoutes(long, subject(), null).routes.map((r) => [r.towards, r.distanceM > 5200])).toEqual([["N", false]]);
    // a fast road on from there leads elsewhere, but they had left the area already
    const on = draw({ o: [0, 0], a: [0, 5100], b: [7000, 5100], s: [0, -300] }, [["o", "a", PRIMARY, "A"], ["a", "b", 0, "B"], ["o", "s", PRIMARY, "S"]]);
    expect(findRoutes(on, subject(), null).routes.map((r) => r.towards)).toEqual(["N"]);
  });
  it("two ways that share most of their road are one route", () => {
    const fork = draw({ o: [0, 0], a: [0, 4000], b: [500, 5400], c: [-500, 5400], s: [0, -300] }, [["o", "a", PRIMARY, "A"], ["a", "b", PRIMARY, "B"], ["a", "c", PRIMARY, "C"], ["o", "s", PRIMARY, "S"]]);
    expect(findRoutes(fork, subject(), null).routes).toHaveLength(1);
  });
  it("says so when there is no place, only a rough one, or no map there", () => {
    const state = (s: Subject, m: RoadMap | null = map) => { const r = findRoutes(m, s, null); return [r.state, r.routes.length]; };
    expect(state(subject({}, { place: null }))).toEqual(["NO_PLACE", 0]);
    expect(state(subject({}, { accuracyM: 500 }))).toEqual(["ROUGH", 0]);
    expect(state(subject({}, { accuracyM: null }))).toEqual(["ROUGH", 0]);
    expect(state(subject(), null)).toEqual(["NO_MAP", 0]);
    const away = subject();
    away.place = { ...away.place!, latitude: 18.4 };
    expect(state(away)).toEqual(["NO_MAP", 0]);
  });
});

describe("cameras on likely routes (AC-08-1, AC-09-1)", () => {
  const cam = (id: string, east: number, north: number) => row(id, east, north, { name: id, working: true });
  const run = (direction: "E" | null) => { data.cameras = [cam("north", 30, 3000), cam("east", 3000, 30), cam("back", 1000, -1470), cam("away", 3000, 300), cam("near", 200, 200)]; return findCameras(cfgs, subject(), direction, map); };
  it("lists those along the roads out, the better route first; as the crow flies counts for nothing", async () => {
    const c = await run("E");
    expect([c.way, asked.map((a) => a.body.location!.radiusM), c.wayStatus]).toEqual(["ROADS", [500, 5000], "ok"]);
    expect(c.cameras.map((x) => [x.id, x.where, x.reasons.find((r) => r.part === "route")?.points ?? null])).toEqual([["back", "ROUTE", 25], ["east", "ROUTE", 25], ["near", "500", null]].sort((a, b) => 0));
  });
  it("the wide answer failing leaves the cameras at the scene, and says so; route cameras never push those out", async () => {
    const wideDown: SourceConfigs = { cameras: { ...cfgs.cameras!, fetchImpl: ((u: string, i: RequestInit) => (JSON.parse(String(i.body)).location.radiusM > 500 ? Promise.resolve(new Response("", { status: 503 })) : cfgs.cameras!.fetchImpl!(u, i))) as typeof fetch } };
    data.cameras = [cam("near", 200, 200)];
    const c = await findCameras(wideDown, subject(), "E", map);
    expect([c.source!.status, c.wayStatus, c.cameras.map((x) => x.id)]).toEqual(["ok", "unavailable", ["near"]]);
    const nearDown: SourceConfigs = { cameras: { ...cfgs.cameras!, fetchImpl: ((u: string, i: RequestInit) => (JSON.parse(String(i.body)).location.radiusM > 500 ? cfgs.cameras!.fetchImpl!(u, i) : Promise.resolve(new Response("", { status: 503 })))) as typeof fetch } };
    const w = await findCameras(nearDown, subject(), "E", map);
    expect([w.source!.status, w.cameras.map((x) => x.id)]).toEqual(["ok", ["near"]]);
    data.cameras = [...Array.from({ length: 45 }, (_, i) => { const x = cam(`r${i}`, 5, -600 - i * 10); return { ...x, data: { ...x.data, kind: "junction" } }; }), { ...cam("scene", 300, 300), recordTime: new Date(Date.now() - 86_400_000).toISOString() }];
    const many = await findCameras(cfgs, subject(), "S", map);
    expect([many.cameras.length, many.cameras.some((x) => x.id === "scene")]).toEqual([40, true]);
    // also not by junctions a ring farther out
    data.cameras = [...Array.from({ length: 45 }, (_, i) => { const x = cam(`r${i}`, 5, -110 - i * 3); return { ...x, data: { ...x.data, kind: "junction", facingDeg: 0, viewM: 400 } }; }), { ...cam("scene", 10, 5), recordTime: new Date(Date.now() - 86_400_000).toISOString() }];
    expect((await findCameras(cfgs, subject({}, { accuracyM: 20 }), "S", map)).cameras.some((x) => x.id === "scene")).toBe(true);
  });
  it("with no direction every route is a guess, and worth less", async () => {
    const c = await run(null);
    expect(Object.fromEntries(c.cameras.map((x) => [x.id, x.reasons.find((r) => r.part === "route")?.points]))).toEqual({ north: 10, east: 10, back: 10, near: undefined });
  });
});

describe("patrol units (FR-PATROL)", () => {
  const go = async (units: Row[], facts: Record<string, string> = {}, x: Parameters<typeof subject>[1] & { direction?: "E" } = {}): Promise<Advice> => { data.units = units; return advise(cfgs, map, subject(facts, x), x.direction); };
  it("main and backup by travel time on the road, not by distance (AC-PAT-1)", async () => {
    // 1 km east on the one-way road in: 2 min. 1.2 km south: 2.4 min. 0.9 km west by the lane: 3.6 min
    const a = await go([unit("west", -900, 0), unit("south", 0, -1200), unit("east", 1000, 0)]);
    expect([a.main!.id, a.main!.minutes, a.backup!.id, a.backup!.minutes]).toEqual(["east", 2, "south", 2]);
    expect(a.units.map((u) => u.id)).toEqual(["east", "south", "west"]);
  });
  it("a unit whose position is over 5 minutes old is not recommended (AC-PAT-2)", async () => {
    const a = await go([unit("old", 100, 0, {}, 5 * 60_000 + 2000), unit("fresh", 0, -1200, {}, 4 * 60_000)]);
    expect([a.units.map((u) => u.id), a.outOfDate, a.backup]).toEqual([["fresh"], 1, null]);
    expect((await go([unit("ahead", 100, 0, {}, -90_000), unit("clock", 0, -1200, {}, -30_000)])).units.map((u) => u.id)).toEqual(["clock"]); // a time to come hides how old it is
  });
  it("a unit on another task counts as ten minutes later, one without what the call needs as three", async () => {
    const units = [unit("busy", 100, 0, { status: "busy", capabilities: ["Armed"] }), unit("plain", 0, 1000), unit("armed", 0, 2000, { capabilities: ["armed"] })];
    expect((await go(units)).units.map((u) => u.id)).toEqual(["plain", "armed", "busy"]);
    const a = await go(units, { weapon_seen: "yes" });
    expect([a.needs, a.units.map((u) => [u.id, u.has, u.lacks])]).toEqual([["armed"], [["armed", ["armed"], []], ["plain", [], ["armed"]], ["busy", ["armed"], []]]]);
    expect((await go([unit("a", 0, 1000), unit("w", 0, 2000, { capabilities: ["women help"] })], {}, { category: "stalking" })).main!.id).toBe("w");
  });
  it("sends a third unit to a junction it can reach before them, if there is one", async () => {
    const near = [unit("m", 100, 0), unit("b", 200, 0)];
    const a = await go([...near, unit("c", 2000, -1000)], {}, { direction: "E" });
    // 0.5 km to Back Road x Link Road, 1 min; they need 3.5 km, 7 min
    expect(a.intercept).toMatchObject({ unit: { id: "c", minutes: 1 }, route: "FIRST", ahead: true, at: { roads: ["Back Road", "Link Road"] } });
    // the call came 40 minutes ago: they may be gone, and the advice says so
    expect((await go([...near, unit("c", 2000, -1000)], {}, { direction: "E", receivedAt: Date.now() - 40 * 60_000 })).intercept!.ahead).toBe(false);
    expect((await go(near)).intercept).toBeNull();
    expect((await go([...near, unit("c", 2000, -1000)], {}, { accuracyM: 600 }))).toMatchObject({ state: "OK", inexact: true, intercept: null, main: { id: "m" } });
  });
  it("who waits: ahead of them before anyone free, then free before busy; and nobody when the place is not exact", async () => {
    const near = [unit("m", 100, 0), unit("b", 0, 200)];
    const who = async (units: Row[], x: object = {}) => (await go([...near, ...units], {}, { direction: "E", ...x })).intercept?.unit.id;
    expect(await who([unit("busy", 2000, -1300, { status: "busy" }), unit("free", 2000, -900)])).toBe("free");
    // free but far beyond the ring road: too late everywhere. Busy, and next to the junction: ahead
    expect(await who([unit("busy", 2000, -1400, { status: "busy" }), unit("free", -5400, 0)])).toBe("busy");
    expect(await who([unit("c", 2000, -1000)], { accuracyM: 100 })).toBe("c");
    expect(await who([unit("c", 2000, -1000)], { accuracyM: 101 })).toBeUndefined();
  });
  it("a unit is on the road it says it is on, not on the one ten metres beside it", async () => {
    // two one-way carriageways, 10 m apart: from the eastbound one the scene in the west is a long way round
    const two = draw({ a: [-2000, 0], b: [2000, 0], c: [2000, 10], d: [-2000, 10] }, [["a", "b", PRIMARY, "Eastbound", 1], ["b", "c", PRIMARY, "Turn"], ["c", "d", PRIMARY, "Westbound", 1], ["d", "a", PRIMARY, "Turn"]]);
    const s = subject();
    s.place = { ...s.place!, ...at(-1000, 10) };
    data.units = [unit("east", 0, 0), unit("west", 0, 10)];
    expect((await advise(cfgs, two, s, null)).units.map((u) => [u.id, u.minutes])).toEqual([["west", 2], ["east", 10]]);
  });
  it("of very many units the nearest are looked at, and the rest is said", async () => {
    const a = await go([...Array.from({ length: 70 }, (_, i) => unit(`far${i}`, 0, 3000 + i)), unit("m", 100, 0), unit("busy", 50, 0, { status: "busy" })]);
    expect([a.main!.id, a.total, a.farther, a.units.some((u) => u.id === "busy")]).toEqual(["m", 60, 12, false]);
  });
  it("without units, with the source down, off the roads or without a place it says so", async () => {
    expect(await go([unit("lost", 3000, 3000)])).toMatchObject({ state: "OK", main: null, total: 0, noWay: 1 });
    data.units = "down";
    expect(await advise(cfgs, map, subject(), null)).toMatchObject({ state: "OK", main: null, source: { status: "unavailable" } });
    expect((await go([unit("u", 0, 0)], {}, { place: null })).state).toBe("NO_PLACE");
    expect((await go([unit("u", 0, 0)], {}, { accuracyM: 3000 })).state).toBe("ROUGH");
    expect((await advise(cfgs, null, subject(), null)).state).toBe("NO_MAP");
  });
  it("answers within 3 seconds even when the unit source hangs", async () => {
    const hang: SourceConfigs = { units: { ...cfgs.units!, timeoutMs: 30_000, fetchImpl: ((_u: string, i: RequestInit) => new Promise((_ok, no) => i.signal?.addEventListener("abort", () => no(new Error("stopped"))))) as typeof fetch } };
    const from = performance.now();
    expect((await advise(hang, map, subject(), null)).source!.status).toBe("timeout");
    expect(performance.now() - from).toBeLessThan(2700);
  });

  const units = () => [unit("m", 100, 0), unit("b", 0, 500), unit("c", 0, -800)];
  const advice = async (id: string) => (await post(id, "patrol")).body as Advice & { adviceId: string };
  it("a dispatcher accepts, changes or rejects; each is kept, and nothing else happens (AC-PAT-3)", async () => {
    data.units = units();
    const id = await incident();
    const { adviceId, main, backup } = await advice(id);
    expect([main!.id, backup!.id]).toEqual(["m", "b"]);
    const before = asked.length;
    expect((await post(id, "patrol/decisions", { adviceId, slot: "MAIN", action: "ACCEPT" })).status).toBe(201);
    expect((await post(id, "patrol/decisions", { adviceId, slot: "BACKUP", action: "CHANGE", unitId: "c", reason: "Knows the area" })).status).toBe(201);
    expect((await post(id, "patrol/decisions", { adviceId, slot: "INTERCEPT", action: "REJECT" })).status).toBe(201);
    expect(asked.length).toBe(before); // no system was told
    expect((await pool.query("SELECT slot, action, suggested_unit AS s, chosen_unit AS c, reason, user_id FROM raise112.patrol_decision ORDER BY at")).rows).toEqual([
      { slot: "MAIN", action: "ACCEPT", s: "m", c: "m", reason: null, user_id: "user-dispatcher" },
      { slot: "BACKUP", action: "CHANGE", s: "b", c: "c", reason: "Knows the area", user_id: "user-dispatcher" },
      { slot: "INTERCEPT", action: "REJECT", s: "c", c: null, reason: null, user_id: "user-dispatcher" },
    ]);
    const lines = (await post(id, "view")).body.data.timeline.filter((x: { kind: string }) => x.kind === "PATROL");
    expect(lines.map((x: { body: object }) => x.body)).toContainEqual({ slot: "BACKUP", action: "CHANGE", unit: "Call c", suggested: "Call b", reason: "Knows the area" });
    expect(await lastAudit()).toMatchObject({ action: "INCIDENT_VIEW" });
  });
  it("the page's marks are those of fresh answers, and change with what the call needs", async () => {
    const id = await incident({ weapon_seen: "yes", direction: "east" });
    const marks = async () => (await post(id, "view")).body.about;
    const about = async (what: string) => (await post(id, what)).body.about;
    const first = await marks();
    expect([first.patrol, first.routes, first.cameras]).toEqual([await about("patrol"), await about("routes"), await about("cameras")]);
    await pool.query("UPDATE raise112.incident_fact SET status = 'REMOVED', decided_by = 'test' WHERE incident_id = $1 AND name = 'weapon_seen'", [id]);
    expect(await marks()).toMatchObject({ routes: first.routes, patrol: expect.not.stringMatching(new RegExp(`^${first.patrol}$`)) });
  });
  it("does not accept advice the call has moved on from, and the page lists what was decided", async () => {
    data.units = units();
    const id = await incident({ weapon_seen: "yes" });
    const { adviceId, routes: r } = await advice(id);
    expect(r).toEqual({ direction: null, confidence: "LOW", because: ["NO_DIRECTION"] }); // the officer who waits on a guess must know it
    await post(id, "patrol/decisions", { adviceId, slot: "MAIN", action: "ACCEPT" });
    await pool.query("UPDATE raise112.incident_fact SET status = 'REMOVED', decided_by = 'test' WHERE incident_id = $1 AND name = 'weapon_seen'", [id]);
    for (const x of [{ action: "ACCEPT" }, { action: "CHANGE", unitId: "c" }]) expect((await post(id, "patrol/decisions", { adviceId, slot: "BACKUP", ...x })).body.error.code).toBe("ADVICE_CHANGED");
    expect((await post(id, "patrol/decisions", { adviceId, slot: "BACKUP", action: "REJECT" })).status).toBe(201);
    const decisions = async (role?: string) => (await post(id, "view", {}, role)).body.decisions;
    expect(await decisions()).toMatchObject([{ adviceId, slot: "BACKUP", action: "REJECT", unitId: null, callSign: null, suggested: "Call b" }, { slot: "MAIN", action: "ACCEPT", unitId: "m", callSign: "Call m" }]);
    expect(await decisions("call_taker")).toBeUndefined();
  });
  it("two dispatchers with their own advice do not both send a main unit; asking again allows a new choice", async () => {
    data.units = units();
    const id = await incident();
    const [one, two] = [(await advice(id)).adviceId, (await advice(id)).adviceId];
    const say = async (adviceId: string, x: object = {}, i = id) => { const r = await post(i, "patrol/decisions", { adviceId, slot: "MAIN", action: "ACCEPT", ...x }); return r.body.error?.code ?? r.status; };
    expect((await Promise.all([say(one), say(two, { action: "CHANGE", unitId: "b" })])).sort()).toEqual([201, "ALREADY_DECIDED"]);
    expect(await say((await advice(id)).adviceId)).toBe(201);
    expect(await say((await advice(id)).adviceId, { unitId: "b" })).toBe("UNIT_UNKNOWN"); // accepts something else than what was suggested
  });
  it("what stands is the newest choice for each place, on every incident", async () => {
    data.units = units();
    const [id, other] = [await incident(), await incident()];
    const say = async (adviceId: string, slot: string, unitId?: string, i = id) => { const r = await post(i, "patrol/decisions", { adviceId, slot, action: unitId ? "CHANGE" : "ACCEPT", ...(unitId ? { unitId } : {}) }); return r.body.error?.code ?? r.status; };
    const [one, two] = [(await advice(id)).adviceId, (await advice(id)).adviceId];
    expect([await say(one, "MAIN"), await say(two, "BACKUP", "m")]).toEqual([201, "UNIT_TAKEN"]); // the same unit twice, by two pieces of advice
    const before = await advice(other);
    expect(await say((await advice(id)).adviceId, "MAIN", "c")).toBe(201); // m is replaced and free again
    expect((await post(id, "patrol/decisions", { adviceId: (await advice(id)).adviceId, slot: "MAIN", action: "REJECT" })).status).toBe(201); // which leaves c standing
    const free = await advice(other);
    expect(free.units.map((u) => [u.id, u.status]).sort()).toEqual([["b", "free"], ["c", "busy"], ["m", "free"]]);
    expect(await say(before.adviceId, "MAIN", "c", other)).toBe("UNIT_TAKEN"); // chosen since that advice was made
  });
  it("a unit busy in its own system is not taken by two without the second knowing", async () => {
    data.units = [unit("m", 100, 0, { status: "busy" }), unit("b", 0, 3000, { status: "busy" })];
    const [x, y] = [await incident(), await incident()];
    const [forX, forY] = [await advice(x), await advice(y)];
    const take = async (i: string, adviceId: string) => (await post(i, "patrol/decisions", { adviceId, slot: "MAIN", action: "ACCEPT" })).body.error?.code ?? "OK";
    expect([await take(x, forX.adviceId), await take(y, forY.adviceId)]).toEqual(["OK", "UNIT_TAKEN"]);
  });
  it("advice counts from when its making began: a decision made meanwhile is not doubled", async () => {
    data.units = units();
    const id = await incident();
    const quick = (await advice(id)).adviceId;
    const real = cfgs.units!.fetchImpl!;
    let go: () => void = () => undefined;
    const reached = new Promise<void>((there) => { cfgs.units!.fetchImpl = (async (u: string, i: RequestInit) => { there(); await new Promise<void>((r) => (go = r)); return real(u, i); }) as typeof fetch; });
    try {
      const slow = advice(id);
      await reached;
      expect((await post(id, "patrol/decisions", { adviceId: quick, slot: "MAIN", action: "ACCEPT" })).status).toBe(201);
      go();
      expect((await post(id, "patrol/decisions", { adviceId: (await slow).adviceId, slot: "MAIN", action: "CHANGE", unitId: "c" })).body.error.code).toBe("ALREADY_DECIDED");
    } finally {
      cfgs.units!.fetchImpl = real;
    }
  });
  it("eight incidents that want one unit at the same moment: one gets it", async () => {
    data.units = [unit("m", 100, 0)];
    const all = await Promise.all(Array.from({ length: 8 }, async () => { const id = await incident(); return { id, adviceId: (await advice(id)).adviceId }; }));
    const got = await Promise.all(all.map(async ({ id, adviceId }) => (await post(id, "patrol/decisions", { adviceId, slot: "MAIN", action: "ACCEPT" })).status));
    expect(got.filter((s) => s === 201)).toHaveLength(1);
  });
  it("a unit accepted for one incident is on a task for the others", async () => {
    data.units = units();
    const [x, y] = [await incident(), await incident()];
    const [forX, forY] = [await advice(x), await advice(y)];
    expect((await post(x, "patrol/decisions", { adviceId: forX.adviceId, slot: "MAIN", action: "ACCEPT" })).status).toBe(201);
    expect((await post(y, "patrol/decisions", { adviceId: forY.adviceId, slot: "MAIN", action: "ACCEPT" })).body.error.code).toBe("UNIT_TAKEN");
    const again = await advice(y);
    expect([again.main!.id, again.units.find((u) => u.id === "m")!.status]).toEqual(["b", "busy"]);
    expect((await advice(x)).units.find((u) => u.id === "m")!.status).toBe("free");
    expect((await post(y, "patrol/decisions", { adviceId: again.adviceId, slot: "MAIN", action: "CHANGE", unitId: "m" })).status).toBe(201); // knowingly
  });
  it("refuses a second decision, one unit twice, a unit that was not offered, and old advice", async () => {
    data.units = units();
    const id = await incident();
    const { adviceId } = await advice(id);
    const decide = async (x: object, a = adviceId, i = id) => { const r = await post(i, "patrol/decisions", { adviceId: a, ...x }); return r.body.error?.code ?? r.status; };
    expect(await decide({ slot: "MAIN", action: "CHANGE", unitId: "nobody" })).toBe("UNIT_UNKNOWN");
    expect(await decide({ slot: "MAIN", action: "CHANGE", unitId: "m" })).toBe("UNIT_UNKNOWN");
    expect(await decide({ slot: "MAIN", action: "CHANGE", unitId: "b" })).toBe(201);
    expect(await decide({ slot: "MAIN", action: "ACCEPT" })).toBe("ALREADY_DECIDED");
    expect(await decide({ slot: "BACKUP", action: "ACCEPT" })).toBe("UNIT_TAKEN");
    expect(await decide({ slot: "BACKUP", action: "ACCEPT" }, adviceId, await incident())).toBe("ADVICE_UNKNOWN");
    await pool.query("UPDATE raise112.patrol_advice SET at = at - interval '301 seconds'");
    expect(await decide({ slot: "BACKUP", action: "CHANGE", unitId: "c" })).toBe("ADVICE_OLD");
    data.units = [];
    expect(await decide({ slot: "MAIN", action: "ACCEPT" }, (await advice(id)).adviceId)).toBe("NOTHING_TO_ACCEPT");
    // two dispatchers at the same moment: one of them wins
    data.units = units();
    const again = (await advice(id)).adviceId;
    expect((await Promise.all([1, 2, 3].map(() => decide({ slot: "MAIN", action: "ACCEPT" }, again)))).sort()).toEqual([201, "ALREADY_DECIDED", "ALREADY_DECIDED"]);
  });
});

describe("vehicles (FR-10)", () => {
  it("reads a partial number", () => {
    expect(["TS09 ?? 4587", "ts-09-??-4587", "??????4587"].map(plateOf)).toEqual(["TS09??4587", "TS09??4587", "??????4587"]);
    expect(["TS0", "??????????", "TS0???????", "TS09*4587", "TS09ఎ4587"].map(plateOf)).toEqual([null, null, null, null, null]);
  });
  const search = async (id: string, body: object) => (await post(id, "vehicles", body)).body as Vehicles;
  it("finds by partial number, or by the last four with colour and type (AC-10-1); shows source and time (AC-10-2)", async () => {
    const id = await incident();
    data.vehicles = [vehicle("a", "TS09XX4587", { linkedToCrime: true }), vehicle("b", "TS09AB4588"), vehicle("c", "TS 10 AB 4587", { colour: "red" }), vehicle("d", "TS11AB4587", { type: "Scooty", colour: undefined, seenAt: undefined })];
    const by = await search(id, { plate: "TS09 ?? 4587" });
    expect(by.vehicles).toHaveLength(1);
    expect(by.vehicles[0]).toMatchObject({ registration: "TS09XX4587", linkedToCrime: true, from: { distanceM: 500, direction: "E" }, seenAt: expect.any(String), recordTime: expect.any(String) });
    expect(by.source).toMatchObject({ status: "ok", retrievedAt: expect.any(String) });
    expect(asked.at(-1)!.body.params).toEqual({ plate: "TS09??4587" });
    // the source ignored the question; what does not fit stays out, what has no colour on record stays in
    expect((await search(id, { last4: "4587", colour: "black", type: "motorcycle" })).vehicles.map((v) => [v.id, v.linkedToCrime, v.seenAt === null]).sort()).toEqual([["a", true, false], ["d", null, true]]);
  });
  it("over 20: asks for more detail and shows none; 20 are shown (AC-10-2)", async () => {
    const id = await incident();
    const many = (n: number) => Array.from({ length: n }, (_, i) => vehicle(`v${i}`, `TS${String(i).padStart(2, "0")}AB4587`));
    data.vehicles = many(21);
    expect(await search(id, { last4: "4587" })).toMatchObject({ state: "TOO_MANY", total: 21, vehicles: [] });
    data.vehicles = many(20);
    expect((await search(id, { last4: "4587" })).vehicles).toHaveLength(20);
  });
  it("needs enough of the number, and keeps numbers out of the audit record", async () => {
    const id = await incident();
    for (const body of [{}, { colour: "black" }, { plate: "TS0" }]) expect((await post(id, "vehicles", body)).body.error.code).toBe("PLATE_INVALID");
    expect((await post(id, "vehicles", { last4: "45" })).status).toBe(400);
    expect(asked).toEqual([]);
    data.vehicles = [vehicle("a", "TS09XX4587")];
    await search(id, { plate: "TS09XX4587", colour: "black" });
    const a = await lastAudit();
    expect(a).toMatchObject({ action: "VEHICLES_VIEW", detail: { by: ["colour", "plate"], total: 1, vehicles: ["a"] } });
    expect(JSON.stringify(a.detail)).not.toMatch(/4587|TS09/); // ids and checksums elsewhere in the record hold any digits by chance
  });
});

describe("watched vehicles (AC-VEH-1)", () => {
  const WATCH = { registration: "TS09XX4587", reason: "Seen at the scene" };
  const round = async () => { await pool.query("UPDATE raise112.vehicle_watch SET ask_at = clock_timestamp()"); return askWatches(pool, cfgs); };
  const watches = async (id: string, role?: string) => (await post(id, "view", {}, role)).body.watches;
  it("a new camera hit goes onto the incident once, and open pages are told", async () => {
    const id = await incident();
    expect((await post(id, "watches", WATCH)).status).toBe(201);
    expect(await lastAudit()).toMatchObject({ action: "VEHICLE_WATCH", purpose: "Seen at the scene" });
    data.vehicles = [vehicle("old", "TS09XX4587", { seenAt: new Date(Date.now() - 3_600_000).toISOString() }), vehicle("other", "TS09XX4588")];
    await round();
    expect((await watches(id))[0].sightings).toEqual([]); // before the call, and another vehicle
    const state = async () => (await call("GET", id, "state", undefined)).body;
    const before = await state();
    data.vehicles = [vehicle("hit", "TS 09 XX 4587")];
    await round();
    await round();
    const after = await state();
    expect([before.sightings, after.sightings, after.changedAt > before.changedAt]).toEqual([0, 1, true]);
    expect((await watches(id))[0]).toMatchObject({ registration: "TS09XX4587", failing: false, sightings: [{ latitude: expect.any(Number), confidence: 0.9 }] });
    expect((await pool.query("SELECT body->>'action' AS a FROM raise112.incident_update WHERE kind = 'VEHICLE' ORDER BY update_id")).rows.map((r) => r.a)).toEqual(["WATCH", "SEEN"]);
  });
  it("from a camera to the incident in under 3 seconds, over the real simulator", async () => {
    const sim = buildSimulator({ key: "s".repeat(40) });
    const live: SourceConfigs = { vehicles: { baseUrl: "http://localhost", key: "s".repeat(40), mode: "simulator", fetchImpl: (async (u: string, i: RequestInit) => {
      const r = await sim.inject({ method: "POST", url: new URL(u).pathname, headers: i.headers as Record<string, string>, payload: String(i.body) });
      return new Response(r.body, { status: r.statusCode, headers: { "content-type": "application/json" } });
    }) as typeof fetch } };
    const id = await incident();
    await post(id, "watches", WATCH);
    await askWatches(pool, live);
    expect((await sim.inject({ method: "POST", url: "/scenarios/sighting", headers: { authorization: `Bearer ${"s".repeat(40)}` }, payload: { registration: "TS09XX4587", latitude: 17.45, longitude: 78.46 } })).statusCode).toBe(201);
    const from = Date.now();
    while ((await call("GET", id, "state", undefined)).body.sightings === 0 && Date.now() - from < 5000) { await askWatches(pool, live); await new Promise((r) => setTimeout(r, 100)); }
    expect(Date.now() - from).toBeLessThan(3000);
    expect((await watches(id))[0].sightings[0]).toMatchObject({ latitude: 17.45, longitude: 78.46, from: { direction: "NE" } });
    await sim.close();
  });
  it("says when the source stops answering, and when it is back", async () => {
    const id = await incident();
    await post(id, "watches", WATCH);
    expect((await watches(id))[0].checked).toBe(false); // "not seen" would claim too much
    const failing = async () => { await round(); return (await watches(id))[0].failing; };
    data.vehicles = "down";
    expect(await failing()).toBe(true);
    const changed = async () => (await call("GET", id, "state", undefined)).body.changedAt;
    const before = await changed();
    expect([await failing(), await changed(), (await watches(id))[0].checked]).toEqual([true, before, false]); // still down is no news
    data.vehicles = [];
    expect(await failing()).toBe(false);
    expect((await watches(id))[0].checked).toBe(true);
  });
  const seen = (id: string, agoMs: number, east = 500, x: object = {}) => ({ ...vehicle(id, "TS09XX4587", { seenAt: new Date(Date.now() - agoMs).toISOString(), ...x }), data: { registration: "TS09XX4587", ...at(east, 0), seenAt: new Date(Date.now() - agoMs).toISOString(), ...x } });
  const times = async (id: string) => (await watches(id))[0].sightings.length;
  it("a vehicle that stands before a camera is one sighting, not one a second; when it moves that is a new one", async () => {
    const id = await incident();
    await post(id, "watches", WATCH);
    for (const [ago, east, n] of [[50_000, 500, 1], [40_000, 520, 1], [30_000, 900, 2], [20_000, 500, 3]] as const) {
      data.vehicles = [seen("v", ago, east)];
      await round();
      expect(await times(id)).toBe(n);
    }
    await pool.query("UPDATE raise112.vehicle_sighting SET seen_at = seen_at - interval '10 minutes', sighting = sighting || jsonb_build_object('seenAt', to_char((seen_at - interval '10 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))");
    data.vehicles = [seen("v", 5000)];
    await round();
    expect(await times(id)).toBe(4); // still there ten minutes later
  });
  it("many sightings neither fill the table nor push the officers' own lines out", async () => {
    const id = await incident();
    await post(id, "watches", WATCH);
    await post(id, "notes", { text: "The officer's note" }, "call_taker");
    data.vehicles = Array.from({ length: 300 }, (_, i) => seen(`v${i}`, 50_000 - i * 100, 500 + i * 300));
    await round();
    expect((await pool.query("SELECT count(*)::int AS n FROM raise112.vehicle_sighting")).rows[0].n).toBe(5);
    await pool.query("INSERT INTO raise112.incident_update (incident_id, kind, body) SELECT $1, 'VEHICLE', '{\"action\":\"SEEN\"}' FROM generate_series(1, 300)", [id]);
    const lines = async (role: string) => (await post(id, "view", {}, role)).body.data.timeline.map((x: { kind: string }) => x.kind);
    expect((await lines("dispatcher")).filter((k: string) => k === "VEHICLE")).toHaveLength(31); // 30 sightings and the start of the watch
    for (const role of ["dispatcher", "call_taker"]) expect(await lines(role)).toContain("NOTE");
  });
  it("a sighting still to come, or without a place, does no harm", async () => {
    const id = await incident();
    await post(id, "watches", WATCH);
    const place = { latitude: undefined, longitude: undefined };
    data.vehicles = [seen("f1", 0, 500, { seenAt: "2094-01-01T00:00:00Z" }), seen("f2", 0, 500, { seenAt: "9999-12-31T23:59:59-10:00" }), seen("now", 20_000, 500, place)];
    const { seenAt } = data.vehicles[2].data;
    await round();
    expect((await watches(id))[0].sightings).toMatchObject([{ seenAt, latitude: null, from: null }]);
    data.vehicles = [seen("now", 0, 500, { seenAt })]; // the same moment, now with its place
    await round();
    expect((await watches(id))[0].sightings).toMatchObject([{ seenAt, latitude: expect.any(Number) }]);
  });
  it("a sighting without a place hides no later one with a place; repeats push no other place out", async () => {
    const id = await incident();
    await post(id, "watches", WATCH);
    data.vehicles = [seen("a", 50_000, 500, { latitude: undefined, longitude: undefined })];
    await round();
    data.vehicles = [seen("b", 45_000, 900)];
    await round();
    expect(await times(id)).toBe(2);
    data.vehicles = [seen("c", 40_000, 4000), ...[1, 2, 3, 4, 5, 6].map((i) => seen(`d${i}`, 30_000 - i * 1000, 500))];
    await round();
    await round();
    expect((await watches(id))[0].sightings.map((s: { from: { distanceM: number } | null }) => s.from && Math.round(s.from.distanceM / 100))).toEqual([5, 40, 9, null]);
  });
  it("a watch another server holds is passed over", async () => {
    const [a, b] = [await incident(), await incident()];
    for (const i of [a, b]) await post(i, "watches", WATCH);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM raise112.vehicle_watch WHERE incident_id = $1 FOR UPDATE", [a]);
      const from = Date.now();
      expect(await Promise.race([askWatches(pool, cfgs), new Promise((r) => setTimeout(() => r("waited"), 1500))])).toBe(1);
      expect(Date.now() - from).toBeLessThan(1400);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  });
  it("the list tells of a sighting only to those who may know, and that is on record", async () => {
    const id = await incident();
    await post(id, "watches", WATCH);
    data.vehicles = [seen("v", 1000)];
    await round();
    const list = async (role: string) => {
      const bearer = await mintTestAccessToken({ audience: "raise112", sub: `user-${role}`, username: role, roles: [role], tenant: "telangana-police", nodes: [AREA] });
      return (await app.inject({ method: "GET", url: "/api/v1/incidents", headers: { authorization: `Bearer ${bearer}` } })).json().incidents[0].seen?.registration;
    };
    expect(await list("dispatcher")).toBe("TS09XX4587");
    expect((await lastAudit()).detail.sightings_of).toEqual([id]);
    expect(await list("call_taker")).toBeUndefined();
    expect((await lastAudit()).detail.sightings_of).toBeUndefined();
  });
  it("an answer that could not be read in full may have been about this vehicle", async () => {
    const id = await incident();
    await post(id, "watches", WATCH);
    data.vehicles = [vehicle("other", "TS09XX0001"), { ...vehicle("v", "TS09XX4587"), confidence: 7 }];
    await round();
    expect((await watches(id))[0].failing).toBe(true);
  });
  it("one locked incident or slow answer holds up no other watch, and none is asked twice at a time", async () => {
    const [a, b] = [await incident(), await incident()];
    await post(a, "watches", WATCH);
    await post(b, "watches", { ...WATCH, registration: "TS09XX0002" });
    data.vehicles = [seen("v", 1000), { ...seen("w", 1000), data: { ...seen("w", 1000).data, registration: "TS09XX0002" } }];
    const holder = await pool.connect();
    const running = new Set<Promise<void>>();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM raise112.incident WHERE incident_id = $1 FOR UPDATE", [a]);
      const from = Date.now();
      expect(await startWatches(pool, cfgs, running)).toBe(2);
      while ((await watches(b))[0].sightings.length === 0 && Date.now() - from < 3000) await new Promise((r) => setTimeout(r, 20));
      expect(Date.now() - from).toBeLessThan(800);
      expect([await startWatches(pool, cfgs, running), await startWatches(pool, cfgs, running)]).toEqual([0, 0]); // on lease, or not due yet
      await Promise.all(running);
      expect(Date.now() - from).toBeLessThan(2500); // it gives up and tries again
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    await round();
    expect(await times(a)).toBe(1);
  });
  it("is asked again a second later, not at once", async () => {
    const id = await incident();
    await post(id, "watches", WATCH);
    expect(await askWatches(pool, cfgs)).toBe(1);
    const wait = async () => Number((await pool.query("SELECT extract(epoch FROM ask_at - clock_timestamp()) AS s FROM raise112.vehicle_watch")).rows[0].s); // by the database's own clock
    const s = await wait();
    expect(s).toBeGreaterThan(0);
    expect(s).toBeLessThanOrEqual(1);
    expect(await askWatches(pool, cfgs)).toBe(0);
    while ((await wait()) > 0) await new Promise((r) => setTimeout(r, 50));
    expect(await askWatches(pool, cfgs)).toBe(1);
  });
  it("a watch ended while its answer is under way gets no sighting; one with sightings stays readable, and the look is on record", async () => {
    const id = await incident();
    await post(id, "watches", WATCH);
    const { watchId } = (await watches(id))[0];
    data.vehicles = [seen("v", 1000)];
    const late: SourceConfigs = { vehicles: { ...cfgs.vehicles!, fetchImpl: (async (u: string, i: RequestInit) => { await post(id, `watches/${watchId}/end`); return cfgs.vehicles!.fetchImpl!(u, i); }) as typeof fetch } };
    await askWatches(pool, late);
    expect((await pool.query("SELECT 1 FROM raise112.vehicle_sighting")).rowCount).toBe(0);
    expect(await watches(id)).toEqual([]);
    await post(id, "watches", WATCH);
    await round();
    const open = (await watches(id))[0];
    await post(id, `watches/${open.watchId}/end`);
    expect(await watches(id)).toMatchObject([{ watchId: open.watchId, ended: true, sightings: [{ from: { direction: "E" } }] }]);
    expect((await lastAudit()).detail.watches).toEqual([open.watchId]);
    expect((await post(id, "watches", WATCH)).status).toBe(201); // and may be watched again
  });
  it("needs a whole number and a reason, no vehicle twice, five at most; it ends by hand or by itself", async () => {
    const id = await incident();
    const start = async (x: object = {}) => { const r = await post(id, "watches", { ...WATCH, ...x }); return r.body.error?.code ?? r.status; };
    expect([await start({ registration: "TS09??4587" }), await start({ registration: "4587" }), await start({ reason: "\u200b\u200b\u200b\u200b\u200b" })]).toEqual(["PLATE_INVALID", "PLATE_INVALID", "PURPOSE_INVALID"]);
    expect([await start(), await start({ registration: "ts 09 xx 4587" })]).toEqual([201, "WATCHED"]);
    for (let i = 1; i < 5; i++) expect(await start({ registration: `TS09XX000${i}` })).toBe(201);
    expect(await start({ registration: "TS09XX0009" })).toBe("TOO_MANY_WATCHES");
    const [w] = await watches(id);
    expect(Date.parse(w.until) - Date.parse(w.since)).toBeLessThanOrEqual(24 * 3_600_000 + 1000);
    expect((await post(await incident(), `watches/${w.watchId}/end`)).body.error.code).toBe("NOT_WATCHED"); // not through another incident
    expect((await post(id, `watches/${w.watchId}/end`)).status).toBe(200);
    expect((await post(id, `watches/${w.watchId}/end`)).body.error.code).toBe("NOT_WATCHED");
    await pool.query("UPDATE raise112.vehicle_watch SET ends_at = clock_timestamp()");
    asked = [];
    expect([await round(), asked.length, (await watches(id)).length]).toEqual([0, 0, 0]);
  });
});

describe("who may do what", () => {
  const ASK: Record<string, [what: string, body: object, roles: string[]]> = {
    routes: ["routes", {}, ["dispatcher", "investigating_officer", "supervisor", "command_centre"]],
    patrol: ["patrol", {}, ["dispatcher", "investigating_officer", "supervisor", "command_centre"]],
    decide: ["patrol/decisions", { adviceId: "00000000-0000-4000-8000-000000000000", slot: "MAIN", action: "ACCEPT" }, ["dispatcher"]],
    vehicles: ["vehicles", { last4: "4587" }, ["dispatcher", "investigating_officer", "supervisor", "command_centre"]],
    watch: ["watches", { registration: "TS09XX4587", reason: "a good reason" }, ["dispatcher", "investigating_officer", "supervisor"]],
  };
  it.each(Object.entries(ASK))("%s", async (_n, [what, body, roles]) => {
    const id = await incident();
    for (const role of RAISE_ROLES) {
      const s = (await post(id, what, body, role)).status;
      expect(roles.includes(role) ? s !== 403 : s === 403 || s === 404, `${role} ${s}`).toBe(true);
      if (!roles.includes(role)) expect(await lastAudit()).toMatchObject({ outcome: "DENIED" });
      expect((await post(id, what, body, role, ["ts.com_other"])).status).toBe(404);
    }
  });
  it("the call taker's page has no units, watches or sightings, nor lines about them", async () => {
    data.units = [unit("m", 100, 0)];
    const id = await incident();
    const { adviceId } = (await post(id, "patrol")).body;
    await post(id, "patrol/decisions", { adviceId, slot: "MAIN", action: "ACCEPT" });
    await post(id, "watches", { registration: "TS09XX4587", reason: "a good reason" });
    const kinds = async (role: string) => { const b = (await post(id, "view", {}, role)).body; return [new Set(b.data.timeline.map((x: { kind: string }) => x.kind)).has("PATROL"), JSON.stringify(b).includes("TS09XX4587"), "watches" in b, b.can.routes]; };
    expect(await kinds("call_taker")).toEqual([false, false, false, false]);
    expect(await kinds("dispatcher")).toEqual([true, true, true, true]);
    expect((await call("GET", id, "state", undefined, "call_taker")).body).not.toHaveProperty("sightings");
  });
});

describe("the real road map of the demo city", () => {
  const roads = readRoads(path.resolve(__dirname, "../../data/roads-hyderabad.json.gz"));
  const S = { ...SCENE, latitude: 17.4412, longitude: 78.4478 };
  const real = (direction: "E" | null): EscapeRoutes => { const s = subject(); s.place = { text: "x", ...S, accuracyM: 40 }; return findRoutes(roads, s, direction); };
  it("three different routes from the demo scene, each in one piece and along the one-way roads", () => {
    const r = real(null);
    expect([r.routes.length, r.map!.source]).toEqual([3, "OpenStreetMap contributors, ODbL 1.0"]);
    for (const x of r.routes) {
      expect(metresToLine(S, x.line)).toBeLessThan(100);
      expect(metresBetween(S, x.line.at(-1)!)).toBeGreaterThanOrEqual(5000);
      x.line.slice(1).forEach((p, i) => expect(metresBetween(x.line[i], p)).toBeLessThan(1500));
      expect(x.stops.length).toBeGreaterThan(0);
    }
    expect(new Set(r.routes.map((x) => x.towards)).size).toBeGreaterThan(1);
  });
  it("advice on the real map comes well inside 3 seconds (AC-PAT-1)", async () => {
    data.units = Array.from({ length: 24 }, (_, i) => ({ ...unit(`u${i}`, 0, 0), data: { ...offset(S, 500 + i * 230, i * 47), callSign: `C${i}`, type: "car", status: "free" } }));
    const s = subject();
    s.place = { text: "x", ...S, accuracyM: 40 };
    const from = performance.now();
    const a = await advise(cfgs, roads, s, null);
    expect(performance.now() - from).toBeLessThan(2000);
    expect([a.main !== null, a.backup !== null, a.intercept !== null, a.total + a.noWay]).toEqual([true, true, true, 24]);
    expect(a.total).toBeGreaterThan(18); // some stand on the airfield or in the lake
  });
  it("50 officers at once on 50 incidents: 95% inside 3 seconds, no source given up, and the service keeps answering (NFR-3)", async () => {
    const units = Array.from({ length: 200 }, (_, i) => ({ ...unit(`u${i}`, 0, 0), data: { ...offset(S, 500 + i * 40, i * 47), callSign: `C${i}`, type: "car", status: "free" } }));
    const slow: SourceConfigs = { units: { ...cfgs.units!, timeoutMs: 2000, fetchImpl: (async () => { await new Promise((r) => setTimeout(r, 50)); return new Response(JSON.stringify({ source: "units", records: units })); }) as typeof fetch } };
    const places = Array.from({ length: 80 }, (_, i) => offset(S, 40 * i, i * 31)).filter((p) => roads.snap(p)).slice(0, 50);
    expect(places).toHaveLength(50);
    let [worst, last] = [0, performance.now()];
    const beat = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 5);
    const from = performance.now();
    const took = await Promise.all(places.map(async (p) => {
      const s = subject();
      s.place = { text: "x", ...p, accuracyM: 40 };
      const a = await advise(slow, roads, s, null);
      expect(a.source!.status).toBe("ok");
      return performance.now() - from;
    }));
    clearInterval(beat);
    took.sort((x, y) => x - y);
    console.log(`50 at once: 95% within ${Math.round(took[47])} ms, longest pause ${Math.round(worst)} ms`);
    expect(took[47]).toBeLessThan(3000);
    expect(worst).toBeLessThan(400);
  }, 20_000);
});
