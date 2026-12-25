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
import { askWatches } from "../vehicle/watch";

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
    expect([c.way, asked[0].body.location!.radiusM]).toEqual(["ROADS", 5000]);
    expect(c.cameras.map((x) => [x.id, x.where, x.reasons.find((r) => r.part === "route")?.points ?? null])).toEqual([["back", "ROUTE", 25], ["east", "ROUTE", 25], ["near", "500", null]].sort((a, b) => 0));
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
    expect(JSON.stringify(a)).not.toMatch(/4587|TS09/);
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
    const failing = async () => { await round(); return (await watches(id))[0].failing; };
    data.vehicles = "down";
    expect(await failing()).toBe(true);
    data.vehicles = [];
    expect(await failing()).toBe(false);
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
});
