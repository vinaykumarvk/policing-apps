// RAISE-112 P05: nearby crime and repeats, against data worked out by hand. Sources answer over the real contract.
import type { AddressInfo } from "node:net";
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import { SOURCE_IDS, type SourceConfigs } from "@puda/api-integrations";
import { offset } from "../../../raise112-simulator/src/data";
import { buildSimulator } from "../../../raise112-simulator/src/server";
import { buildRaiseApp } from "../app";
import { loadConfig } from "../config";
import { atLeast, DAY, festivalsListed, findRepeats, metresBetween } from "../geo/repeats";
import { saveIncident } from "../incidents";

const AREA = "ts.com_demo";
const SCENE = { latitude: 17.44, longitude: 78.45 };
const NOW = Date.now();
const KEY = "s".repeat(40);
type Row = { id: string; recordTime: string; confidence: number; data: Record<string, unknown> };
const row = (id: string, metres: number, daysAgo: number, data: object, deg = 0): Row => ({ id, recordTime: new Date(NOW - daysAgo * DAY).toISOString(), confidence: 1, data: { ...offset(SCENE, metres, deg), ...data } });
const snatch = { category: "chain_snatching", mo: ["two on a motorcycle"] };
const fir = (id: string, m: number, d: number, extra: object = {}) => row(id, m, d, { ...snatch, firNo: id, precision: "exact", stationPath: "ts.a", ...extra });

// Worked out by hand. Calls (snatching): 500 m 0.5 d, 1500 m 5 d, 1900 m 60 d, 2500 m 20 d, 2900 m 200 d, 3500 m 1 d.
const DATA: Record<string, Row[]> = {
  calls112: [
    row("c1", 500, 0.5, snatch), row("c2", 1500, 5, snatch, 90), row("c3", 1900, 60, { category: "chain_snatching", mo: ["Helmet kept on"] }, 180), row("c4", 2500, 20, snatch, 270), row("c5", 2900, 200, snatch, 45),
    row("c6", 3500, 1, snatch), row("c7", 100, 1, { category: "robbery", mo: ["poses as an official"] }), row("OWN", 1, 0.001, snatch),
  ],
  cctns: [
    fir("f1", 900, 10), fir("f2", 2999, 80, {}), fir("f3", 1200, 100),
    // known only to station level: near the scene on the map, but not where it happened
    fir("s1", 50, 10, { precision: "station" }), fir("s2", 60, 20, { precision: "station", stationPath: "ts.b", latitude: undefined, longitude: undefined }), fir("s3", 60, 30, { precision: "station", stationPath: "ts.b" }), fir("s4", 60, 200, { precision: "station" }),
  ],
  techdatum: [row("p1", 1800, 3, { ...snatch, cases: 4 }), row("p2", 200, 3, { category: "robbery", mo: ["x"], cases: 2 })],
  cameras: [row("k1", 90, 0, { name: "a", working: true }), row("k2", 2100, 0, { name: "b", working: false })],
  units: [row("u1", 800, 0, { callSign: "a", type: "car", status: "free" }), row("u2", 850, 6 / 1440, { callSign: "b", type: "car", status: "free" })],
};
let pool: pg.Pool;
let app: FastifyInstance;
let answers: Record<string, () => Response | Promise<Response>>;
let asked: { source: string; body: { location: { radiusM: number }; category: string | null } }[];
const cfgs: SourceConfigs = Object.fromEntries(SOURCE_IDS.map((id) => [id, {
  baseUrl: "http://localhost", key: KEY, mode: "simulator" as const, timeoutMs: 300,
  fetchImpl: (async (u: string, i: RequestInit) => {
    const source = String(u).split("/").at(-2)!;
    asked.push({ source, body: JSON.parse(String(i.body)) });
    if (!answers[source]) return new Response(JSON.stringify({ source, records: DATA[source] }));
    return Promise.race([answers[source](), new Promise<Response>((_, no) => i.signal!.addEventListener("abort", () => no(new Error("aborted"))))]);
  }) as typeof fetch,
}]));
const mint = (role: string, nodes = [AREA]) => mintTestAccessToken({ audience: "raise112", sub: `user-${role}`, username: role, roles: [role], tenant: "telangana-police", nodes });
let made = 0;
const incident = async (place: object | undefined = { text: "Demo Market", ...SCENE, accuracyM: 40 }, category = "chain_snatching", daysAgo = 0) =>
  (await saveIncident(pool, { source: "112", sourceRef: made++ === 0 ? "OWN" : `R-${made}`, sourceVersion: 1, areaPath: AREA, receivedAt: new Date(NOW - daysAgo * DAY).toISOString(), data: { place: place as never } }, async (c, id) => {
    await c.query("INSERT INTO raise112.incident_category (incident_id, source_version, category, origin) VALUES ($1, 1, $2, 'RULES')", [id, category]);
  })).incidentId;
const ask = async (id: string, body: object = {}, role = "dispatcher", nodes = [AREA], to = app) => {
  const r = await to.inject({ method: "POST", url: `/api/v1/incidents/${id}/nearby`, headers: { authorization: `Bearer ${await mint(role, nodes)}` }, payload: body });
  return { status: r.statusCode, body: r.json() };
};
const ring = (b: { rings: object[] }) => b.rings.map((r) => Object.values(r));

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL, max: 5 });
  await ensureTestPlatformKey();
  app = await buildRaiseApp({ pool, sources: cfgs, logger: false });
});
afterAll(async () => {
  await app?.close();
  await pool?.end();
});
beforeEach(async () => {
  answers = {};
  asked = [];
  made = 0;
  await pool.query("DELETE FROM raise112.incident");
});

describe("nearby crime (FR-05)", () => {
  it("counts within 1, 2 and 3 km match the hand-worked data (AC-05-1)", async () => {
    const { status, body } = await ask(await incident());
    expect(status).toBe(200);
    // radius, calls, FIRs, patterns, cameras, units: 90 days, chain snatching, the incident itself left out
    expect(ring(body)).toEqual([[1000, 1, 1, 0, 1, 1], [2000, 3, 1, 1, 1, 1], [3000, 4, 2, 1, 2, 1]]);
    expect(body.unitsOutOfDate).toBe(1);
    expect(body.items.map((x: { id: string; distanceM: number }) => [x.id, x.distanceM])).toEqual([["c1", 500], ["f1", 900], ["c2", 1500], ["c3", 1900]]);
    expect(asked.map((a) => a.source).sort()).toEqual(["calls112", "cameras", "cctns", "techdatum", "units"]); // never offenders or vehicles
  });

  it("FIRs known only to station level are counted by themselves and in no circle (AC-05-3)", async () => {
    const { body } = await ask(await incident(), { days: 90 });
    expect(body.stationOnly).toEqual({ total: 3, stations: [{ stationPath: "ts.b", count: 2 }, { stationPath: "ts.a", count: 1 }] });
    expect(body.items.some((x: { id: string }) => x.id.startsWith("s"))).toBe(false);
  });

  it("radius, period, category and method can be changed (AC-05-2), and every period is covered (AC-06-1)", async () => {
    const id = await incident();
    const of = async (b: object) => (await ask(id, b)).body;
    expect((await of({ radiusM: 3000 })).periods).toEqual([
      { days: 1, calls: 1, firs: 0 }, { days: 7, calls: 2, firs: 0 }, { days: 30, calls: 3, firs: 1 }, { days: 90, calls: 4, firs: 2 }, { days: 180, calls: 4, firs: 3 }, { days: 365, calls: 5, firs: 3 },
    ]);
    expect((await of({ radiusM: 1500 })).periods[3].calls).toBe(2); // c2 lies exactly on this circle
    expect((await of({ radiusM: 1499 })).periods[3].calls).toBe(1);
    expect((await of({ days: 7 })).rings[2]).toMatchObject({ calls: 2, firs: 0 });
    expect((await of({ from: new Date(NOW - 70 * DAY).toISOString(), to: new Date(NOW - 15 * DAY).toISOString() })).rings[2]).toMatchObject({ calls: 2, firs: 0 });
    expect((await of({ category: "robbery" })).rings[0]).toMatchObject({ calls: 1, firs: 0, hotspots: 1 });
    expect((await of({ category: null })).rings[0]).toMatchObject({ calls: 2, firs: 1, hotspots: 1 });
    const mo = await of({ mo: "helmet kept on" });
    expect(mo.rings[1]).toMatchObject({ calls: 1, firs: 0 });
    expect(mo.mos).toEqual([{ mo: "two on a motorcycle", count: 3 }, { mo: "Helmet kept on", count: 1 }]); // the choice stays complete
    await of({ radiusM: 5000 });
    expect(asked.at(-1)!.body.location.radiusM).toBe(5000);
    for (const b of [{ radiusM: 99 }, { radiusM: 10_001 }, { days: 5 }, { from: new Date().toISOString() }, { category: "x" }, { from: "2026-02-01T00:00:00Z", to: "2026-01-01T00:00:00Z" }, { from: "2020-01-01T00:00:00Z", to: "2026-01-01T00:00:00Z" }, { days: 7, from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" }]) {
      expect((await ask(id, b)).status, JSON.stringify(b)).toBe(400);
    }
  });

  it("a source that is slow, down or broken is 'not known', not zero, and the others still answer (NFR-2)", async () => {
    answers = { calls112: () => new Promise<Response>(() => undefined), cctns: () => new Response("", { status: 503 }), units: () => new Response("<html>") };
    const started = Date.now();
    const { body } = await ask(await incident());
    expect(Date.now() - started).toBeLessThan(2000);
    expect(body.rings[2]).toEqual({ radiusM: 3000, calls: null, firs: null, hotspots: 1, cameras: 2, units: null });
    expect(Object.fromEntries(body.sources.map((s: { source: string; status: string }) => [s.source, s.status]))).toEqual({ calls112: "timeout", cctns: "unavailable", techdatum: "ok", cameras: "ok", units: "malformed" });
    expect([body.stationOnly, body.unitsOutOfDate, body.repeats.calls, body.repeats.firs, body.periods[0].calls]).toEqual([null, null, null, null, null]);
    answers = { calls112: () => new Response(JSON.stringify({ source: "calls112", records: [...DATA.calls112, { id: "BAD" }] })) };
    expect((await ask(await incident())).body.sources[0]).toMatchObject({ status: "ok", rejected: 1 });
    const none = await buildRaiseApp({ pool, logger: false });
    expect((await ask(await incident(), {}, "dispatcher", [AREA], none)).body.rings[0]).toEqual({ radiusM: 1000, calls: null, firs: null, hotspots: null, cameras: null, units: null });
    await none.close();
  });

  it("no exact circles for a vague place, and nothing is asked without one", async () => {
    const vague = (await ask(await incident({ text: "near the lake", ...SCENE, accuracyM: 1500 }))).body;
    expect(vague.place).toEqual({ use: "ROUGH", accuracyM: 1500 });
    expect([vague.rings[0].calls, vague.rings[0].cameras, vague.rings[1].calls]).toEqual([null, null, 3]);
    asked = [];
    const none = (await ask(await incident({ text: "somewhere" }))).body;
    expect(none.place.use).toBe("NONE");
    for (const p of [{ latitude: 0, longitude: 0 }, { latitude: 78.45, longitude: 17.44 }]) expect((await ask(await incident({ text: "x", accuracyM: 10, ...p }))).body.place.use).toBe("NONE");
    expect(none.rings.every((r: { calls: null }) => r.calls === null)).toBe(true);
    expect(asked).toEqual([]);
  });

  it("a place of unknown accuracy gives no counts; an error as wide as the circle gives none for that circle", async () => {
    const unknown = (await ask(await incident({ text: "near the lake", ...SCENE }))).body;
    expect(unknown.place).toEqual({ use: "ROUGH", accuracyM: null });
    expect([unknown.rings[2].calls, unknown.items, unknown.repeats.calls]).toEqual([null, [], null]);
    const edge = (await ask(await incident({ text: "x", ...SCENE, accuracyM: 1000 }))).body;
    expect([edge.rings[0].calls, edge.rings[1].calls]).toEqual([null, 4]); // the call OWN belongs to the first incident, so here it counts
  });

  it("the period ends with the call, never in the future, and a record on the edge of a circle is inside", async () => {
    const old = (await ask(await incident(undefined, "chain_snatching", 4))).body;
    expect(old.rings[2]).toMatchObject({ calls: 3, firs: 2, hotspots: 0 }); // c1 and the pattern came after this call
    const id = await incident();
    const ahead = (await ask(id, { from: new Date(NOW - 10 * DAY).toISOString(), to: new Date(NOW + 30 * DAY).toISOString() })).body;
    expect(Date.parse(ahead.filter.to)).toBeLessThanOrEqual(Date.now());
    expect(ahead.periods[1].calls).toBe(3); // c1, c2 and OWN, counted back from now and not from next month
  });

  it("other means every category; wording differs between sources; an unknown category is reported as unread", async () => {
    expect((await ask(await incident(undefined, "other"))).body).toMatchObject({ filter: { category: null }, rings: [{ calls: 2 }, {}, {}] });
    answers = { calls112: () => new Response(JSON.stringify({ source: "calls112", records: [row("a", 100, 1, { category: "Chain Snatching" }), row("b", 100, 2, { category: "chain-snatching" }), row("c", 100, 2, { category: "IPC 379" })] })) };
    const { body } = await ask(await incident());
    expect(body.rings[0].calls).toBe(2);
    expect(body.sources[0]).toMatchObject({ source: "calls112", rejected: 1 });
    expect((await ask(await incident(), { category: "robbery" })).body.stationOnly).toEqual({ total: 0, stations: [] });
    expect((await ask(await incident(), { days: 1 })).body.rings[1].hotspots).toBe(0);
  });

  it("an FIR counts on the day of the crime; its hour is judged only when known; one id counts once", async () => {
    const at = (iso: string) => new Date(iso).toISOString();
    const reg = (i: number) => new Date(NOW - i * 11 * DAY - (NOW % DAY) + 5 * 3_600_000).toISOString(); // always written down at 10:30 in India
    const firs = Array.from({ length: 6 }, (_, i) => ({ ...fir(`g${i}`, 300 + 250 * i, 0), recordTime: reg(i + 1) }));
    answers = { cctns: () => new Response(JSON.stringify({ source: "cctns", records: [...firs, firs[0]] })) };
    let { body } = await ask(await incident());
    expect(body.rings[1].firs).toBe(6);
    expect(body.repeats.firs.found.filter((r: { kind: string }) => r.kind === "hour")).toEqual([]);
    expect(body.repeats.firs.checked).not.toContain("hour");
    expect(body.items.find((x: { id: string }) => x.id === "g0").timeOf).toBe("record");
    const crimes = firs.map((f) => ({ ...f, data: { ...f.data, occurredAt: at(new Date(Date.parse(f.recordTime) - 12 * 3_600_000).toISOString()) } })); // 22:30
    answers = { cctns: () => new Response(JSON.stringify({ source: "cctns", records: crimes })) };
    ({ body } = await ask(await incident()));
    expect(body.repeats.firs.found.find((r: { kind: string }) => r.kind === "hour")).toMatchObject({ count: 6, of: 6 });
    expect(body.items.find((x: { id: string }) => x.id === "g0")).toMatchObject({ timeOf: "event", at: crimes[0].data.occurredAt });
  });

  it("the call taker and first responder may not ask; another area looks like no incident; every look is audited", async () => {
    const id = await incident();
    await pool.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) VALUES ($1, 'user-first_responder', 'first_responder', 'x')", [id]);
    for (const [role, nodes, want] of [["call_taker", [AREA], 403], ["first_responder", [AREA], 403], ["supervisor", [AREA], 200], ["dispatcher", ["ts.other"], 404]] as const) expect((await ask(id, {}, role, [...nodes])).status, role).toBe(want);
    const log = (await pool.query("SELECT outcome, detail FROM raise112.audit_event WHERE action = 'NEARBY_VIEW' AND entity_id = $1 ORDER BY position", [id])).rows;
    expect(log.map((r) => r.outcome)).toEqual(["DENIED", "DENIED", "ALLOWED", "DENIED"]);
    expect(Object.keys(log[2].detail).sort()).toEqual(["category", "from", "items", "radius_m", "to"]);
  });

  it("the real simulator answers in under 5 seconds, also with one source slow", async () => {
    const sim = buildSimulator({ key: KEY });
    await sim.listen({ port: 0, host: "127.0.0.1" });
    const env = { RAISE112_DATABASE_URL: "postgres://x", RAISE112_SOURCES_BASE_URL: `http://127.0.0.1:${(sim.server.address() as AddressInfo).port}`, RAISE112_SOURCES_KEY: KEY };
    const real = await buildRaiseApp({ pool, sources: loadConfig(env).sources, logger: false });
    const id = await incident({ text: "Demo Market, gate 2", latitude: 17.4412, longitude: 78.4478, accuracyM: 40 });
    const { body } = await ask(id, { days: 365 }, "dispatcher", [AREA], real);
    expect(body.sources.every((s: { status: string }) => s.status === "ok")).toBe(true);
    expect(body.items.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining(["CALL-S1", "FIR-S1", "FIR-S2"]));
    await sim.inject({ method: "PUT", url: "/faults/cctns", headers: { authorization: `Bearer ${KEY}` }, payload: { fault: "slow", delayMs: 8000 } });
    const started = Date.now();
    expect((await ask(id, {}, "dispatcher", [AREA], real)).body.rings[0].firs).toBeNull();
    expect(Date.now() - started).toBeLessThan(5000);
    await real.close();
    sim.server.closeAllConnections();
    await sim.close();
    expect(() => loadConfig({ ...env, RAISE112_SOURCES_KEY: "" })).toThrow(/RAISE112_SOURCES/);
  }, 15_000);
});

describe("repeats (FR-06)", () => {
  const to = Date.parse("2026-12-31T18:30:00Z"); // midnight, India
  const from = to - 365 * DAY;
  let seed = 5;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const anywhere = () => offset(SCENE, Math.sqrt(rnd()) * 2000, rnd() * 360);
  const at = (iso: string, p = anywhere()) => ({ at: Date.parse(iso), ...p });
  const kinds = (list: ReturnType<typeof at>[], f = from, t = to) => Object.fromEntries(findRepeats(list, f, t, SCENE, 2000).found.map((r) => [r.kind, r]));

  it("distance and chance match known values", () => {
    expect(metresBetween({ latitude: 0, longitude: 0 }, { latitude: 1, longitude: 0 })).toBeCloseTo(111_194.9, 0);
    expect(atLeast(3, 3, 0.5)).toBeCloseTo(0.125, 10);
    expect(atLeast(2, 4, 0.25)).toBeCloseTo(67 / 256, 10);
  });

  it("finds the hour, weekday, season, festival and spot that repeat", () => {
    // 19:00-21:59 India time is 13:30-16:29 UTC; spread over weekdays and months
    const evening = ["2026-01-05T13:40:00Z", "2026-03-10T14:30:00Z", "2026-05-20T15:40:00Z", "2026-07-02T16:00:00Z", "2026-09-04T14:10:00Z", "2026-11-14T13:35:00Z"];
    expect(kinds(evening.map((x) => at(x)))).toEqual({ hour: { kind: "hour", value: "19", count: 6, of: 6, expected: 0.8 } });
    // 23:00 UTC on Thursday is already Friday in India
    const fridays = ["2026-01-08T23:00:00Z", "2026-03-13T03:00:00Z", "2026-05-15T07:00:00Z", "2026-07-17T11:00:00Z", "2026-11-13T15:00:00Z"];
    expect(kinds(fridays.map((x) => at(x))).weekday).toMatchObject({ value: "5", count: 5, expected: 0.7 });
    const monsoon = ["2026-06-02T01:00:00Z", "2026-06-24T05:00:00Z", "2026-07-06T09:00:00Z", "2026-07-25T13:00:00Z", "2026-08-06T17:00:00Z", "2026-08-21T21:00:00Z"];
    expect(kinds(monsoon.map((x) => at(x))).season).toMatchObject({ value: "monsoon", count: 6 });
    const ganesh = ["2026-09-14T02:00:00Z", "2026-09-17T08:00:00Z", "2026-09-22T14:00:00Z", "2026-02-03T20:00:00Z"];
    expect(kinds(ganesh.map((x) => at(x))).festival).toMatchObject({ value: "ganesh", count: 3, of: 4, expected: 0.1 });
    const spot = offset(SCENE, 1000, 90);
    const same = ["2026-01-05T01:00:00Z", "2026-04-07T07:00:00Z", "2026-08-13T13:00:00Z", "2026-11-20T19:00:00Z"].map((x, i) => at(x, offset(spot, 40 * i, 90 * i)));
    const place = kinds(same).place;
    expect(place).toMatchObject({ count: 4, of: 4 });
    expect(Math.abs(Number(place.value) - 1000)).toBeLessThan(130);
  });

  it("two alike are not a repeat, and a short period does not claim a season", () => {
    expect(kinds([at("2026-09-14T02:00:00Z"), at("2026-09-14T02:10:00Z")])).toEqual({});
    const winter = Array.from({ length: 8 }, (_, i) => at(new Date(to - (i * 9 + 1.3 * i) * DAY).toISOString()));
    const short = findRepeats(winter, to - 90 * DAY, to, SCENE, 2000);
    expect(short.found.some((r) => r.kind === "season")).toBe(false);
    expect(short.checked).toEqual(["place", "hour", "weekday", "festival"]); // what was not judged is not called clear
    expect(findRepeats(winter, from, to, SCENE, 2000).checked).toContain("season");
    expect(findRepeats(winter.slice(0, 2), from, to, SCENE, 2000).checked).toEqual([]);
    expect([festivalsListed(from, to), festivalsListed(from, to + 40 * DAY)]).toEqual([true, false]);
  });

  it("five callers about one crime are one event, not a repeat", () => {
    const calls = Array.from({ length: 5 }, (_, i) => ({ at: from + 100 * DAY + i * 20_000, ...offset(SCENE, 30 * i, 0) }));
    expect(findRepeats(calls, from, to, SCENE, 2000).found).toEqual([]);
  });

  it("ten thousand records do not hold up the server", () => {
    const many = Array.from({ length: 10_000 }, () => ({ at: from + rnd() * (to - from), ...anywhere() }));
    const started = performance.now();
    findRepeats(many, from, to, SCENE, 2000);
    findRepeats(many.map((x) => ({ ...x, ...SCENE })), from, to, SCENE, 2000); // all at one spot
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it("evenly spread records are rarely flagged", () => {
    const wrong: Record<string, number> = {};
    const RUNS = 600;
    for (let i = 0; i < RUNS; i++) {
      const list = Array.from({ length: 4 + Math.floor(rnd() * 40) }, () => ({ at: from + rnd() * (to - from), ...anywhere() }));
      for (const r of findRepeats(list, from, to, SCENE, 2000).found) wrong[r.kind] = (wrong[r.kind] ?? 0) + 1;
    }
    for (const [kind, n] of Object.entries(wrong)) expect(n / RUNS, kind).toBeLessThan(0.025);
  });
});
