// RAISE-112 P07: suspect leads (FR-07) and cameras (FR-08, FR-09), against points worked out by hand. Real Postgres; the
// sources answer over the real contract.
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import { SOURCE_IDS, type SourceConfigs } from "@puda/api-integrations";
import { offset } from "../../../raise112-simulator/src/data";
import { RAISE_ROLES } from "../access";
import { buildRaiseApp } from "../app";
import { saveIncident } from "../incidents";
import { bearing, directionOf, type Cameras } from "../leads/cameras";
import { LEAD_NOTICE, type Leads } from "../leads/suspects";

const AREA = "ts.com_demo";
const SCENE = { latitude: 17.44, longitude: 78.45 };
const DAY = 86_400_000;
const NOW = Date.now();
const day = (n: number) => new Date(NOW + 5.5 * 3_600_000 - n * DAY).toISOString().slice(0, 10);
type Row = { id: string; recordTime: string; confidence: number; data: Record<string, unknown> };
const row = (id: string, metres: number, deg: number, data: object, ageMs = 0): Row => ({ id, recordTime: new Date(NOW - ageMs).toISOString(), confidence: 0.9, data: { ...offset(SCENE, metres, deg), ...data } });
const person = (id: string, metres: number, x: object = {}) => row(id, metres, 90, { personRef: `P-${id}`, name: `Demo ${id}`, categories: ["chain_snatching"], mo: ["two on a motorcycle"], vehicleTypes: ["motorcycle"], weapons: ["knife"], custody: "free", ...x });
const camera = (id: string, metres: number, deg: number, x: object = {}, ageMs = 0) => row(id, metres, deg, { name: `Cam ${id}`, working: true, ...x }, ageMs);

let pool: pg.Pool;
let app: FastifyInstance;
let data: Record<string, Row[] | "down">;
let asked: { source: string; body: { location: { radiusM: number } } }[];
const cfgs: SourceConfigs = Object.fromEntries(SOURCE_IDS.map((id) => [id, {
  baseUrl: "http://localhost", key: "k".repeat(40), mode: "simulator" as const, timeoutMs: 500,
  fetchImpl: (async (_u: string, i: RequestInit) => {
    asked.push({ source: id, body: JSON.parse(String(i.body)) });
    return data[id] === "down" ? new Response("", { status: 503 }) : new Response(JSON.stringify({ source: id, records: data[id] ?? [] }));
  }) as typeof fetch,
}]));
const BIKE = { offender_count: "2", vehicle_type: "motorcycle" };
const incident = async (facts: Record<string, string> = { ...BIKE, weapon_type: "knife" }, x: { category?: string | null; place?: object | null } = {}) => {
  const place = x.place === undefined ? { text: "Demo Market", ...SCENE, accuracyM: 40 } : x.place;
  const { incidentId } = await saveIncident(pool, { source: "112", sourceRef: "L-1", sourceVersion: 1, areaPath: AREA, receivedAt: new Date(NOW).toISOString(), data: place ? { place: place as never } : {} }, async (c, id) => {
    if (x.category !== null) await c.query("INSERT INTO raise112.incident_category (incident_id, source_version, category, origin) VALUES ($1, 1, $2, 'RULES')", [id, x.category ?? "chain_snatching"]);
    for (const [name, value] of Object.entries(facts)) await c.query("INSERT INTO raise112.incident_fact (incident_id, name, value, quote, origin) VALUES ($1, $2, $3, 'x', 'RULES')", [id, name, value]);
  });
  await pool.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) SELECT $1, 'user-' || r, r, 'test' FROM unnest($2::text[]) r", [incidentId, ["first_responder", "investigating_officer"]]);
  return incidentId;
};
const post = async (id: string, what: "leads" | "cameras", body: object, role = "supervisor", nodes = [AREA]) => {
  const bearer = await mintTestAccessToken({ audience: "raise112", sub: `user-${role}`, username: role, roles: [role], tenant: "telangana-police", nodes });
  const r = await app.inject({ method: "POST", url: `/api/v1/incidents/${id}/${what}`, headers: { authorization: `Bearer ${bearer}` }, payload: body });
  return { status: r.statusCode, body: r.json() };
};
const leads = async (id: string): Promise<Leads> => (await post(id, "leads", { purpose: "Checking case D-1" })).body;
const cameras = async (id: string, body: object = {}): Promise<Cameras> => (await post(id, "cameras", body)).body;
const lastAudit = async () => (await pool.query("SELECT * FROM raise112.audit_event ORDER BY position DESC LIMIT 1")).rows[0];
const order = (l: Leads) => l.leads.map((x) => [x.recordId, x.points]);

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
  data = {};
  asked = [];
  await pool.query("DELETE FROM raise112.incident");
});

describe("suspect leads (FR-07)", () => {
  it("ranks by crime type, method, vehicle, weapon, distance and history, with a reason for each (AC-07-1, AC-07-2)", async () => {
    data.offenders = [
      person("far", 6000), // 30 + 25 + 15 + 10
      person("best", 900, { cases: [{ category: "Chain Snatching", count: 3 }, { category: "robbery", count: 9 }] }), // all: 100
      person("car", 2500, { vehicleTypes: ["car"], weapons: undefined, cases: [{ category: "chain_snatching", count: 1 }] }), // 30 + 25 + 7 + 5
      person("method", 4000, { categories: ["robbery"], weapons: ["Rod"] }), // 25 + 15 + 4
    ];
    const l = await leads(await incident());
    expect(order(l)).toEqual([["best", 100], ["far", 80], ["car", 67], ["method", 44]]);
    expect(l.leads[0].reasons.map((r) => [r.part, r.value])).toEqual([["category", "chain_snatching"], ["method", "two on a motorcycle"], ["vehicle", "motorcycle"], ["weapon", "knife"], ["distance", "900"], ["history", "3"]]);
    expect(l.leads[2].differs).toEqual([{ part: "vehicle", value: "car" }]); // no weapon on record is not a different weapon
    expect(l.leads[3].differs).toEqual([{ part: "category", value: "robbery" }, { part: "weapon", value: "rod" }]);
    for (const x of l.leads) {
      expect(x.notice).toBe("Investigative lead only. Human verification required.");
      expect(x.points).toBe(x.reasons.reduce((n, r) => n + r.points, 0));
    }
    expect(LEAD_NOTICE).toBe(l.leads[0].notice);
    expect(asked.map((a) => [a.source, a.body.location.radiusM])).toEqual([["offenders", 10_000]]);
  });

  it("living near, release, bail and warrants alone never put anyone on the list, and add no points (AC-07-4)", async () => {
    const context = { releasedOn: day(2), warrants: 3, custody: "bail" };
    const unlike = { categories: ["stalking"], mo: ["poses as an official"], vehicleTypes: ["car"], weapons: ["stick"] };
    data.offenders = [
      person("released", 10, { ...unlike, ...context }),
      person("kind-only", 10, { ...unlike, ...context, categories: ["chain_snatching"], cases: [{ category: "chain_snatching", count: 9 }] }),
      person("bike-only", 10, { ...unlike, ...context, vehicleTypes: ["motorcycle"] }),
      person("bike-and-knife", 10, { ...unlike, ...context, vehicleTypes: ["motorcycle"], weapons: ["knife"] }),
      person("a", 2000), person("b", 2000, context),
    ];
    const l = await leads(await incident());
    expect(order(l)).toEqual([["a", 87], ["b", 87]]);
    expect(l.leads[1].context).toEqual({ custody: "bail", releasedOn: day(2), daysSinceRelease: 2, warrants: 3 });
    expect(JSON.stringify(l.leads[1].reasons)).not.toMatch(/releas|bail|warrant/);
  });

  it("religion, caste, gender, community and the name change nothing and never come out (AC-07-3)", async () => {
    const id = await incident();
    const people = () => [person("a", 900), person("b", 900), person("c", 2000)];
    data.offenders = people();
    const plain = await leads(id);
    const secret = ["religion", "caste", "gender", "community", "sex", "tribe"];
    for (const turn of [0, 1, 2]) {
      data.offenders = people().map((p, i) => ({ ...p, data: { ...p.data, ...Object.fromEntries(secret.map((k) => [k, `value-${(i + turn) % 3}`])), name: ["Aa", "Zz", "Mm"][(i + turn) % 3] } }));
      const l = await leads(id);
      expect(l.leads.map((x) => ({ ...x, name: "" }))).toEqual(plain.leads.map((x) => ({ ...x, name: "" })));
      expect(JSON.stringify(l)).not.toMatch(/value-\d|religion|caste|gender|community/);
    }
  });

  it("needs a reason, and records who looked, why, and whose names were shown (AC-07-5)", async () => {
    data.offenders = [person("a", 900)];
    const id = await incident();
    for (const purpose of ["a    ", "", "reason\u0000x"]) expect((await post(id, "leads", { purpose })).status, JSON.stringify(purpose)).toBe(400);
    expect((await post(id, "leads", {})).status).toBe(400);
    expect(asked).toEqual([]);
    expect((await post(id, "leads", { purpose: "Checking case D-1" }, "investigating_officer")).status).toBe(200);
    const a = await lastAudit();
    expect(a).toMatchObject({ actor_id: "user-investigating_officer", action: "LEADS_VIEW", entity_id: id, outcome: "ALLOWED", purpose: "Checking case D-1", detail: { people: ["P-a"] } });
    expect(JSON.stringify(a)).not.toContain("Demo a");
  });

  it("shows no name when the look cannot be recorded", async () => {
    data.offenders = [person("a", 900)];
    const id = await incident();
    await pool.query("ALTER TABLE raise112.audit_event ADD CONSTRAINT tmp_leads CHECK (action <> 'LEADS_VIEW') NOT VALID");
    try {
      const r = await post(id, "leads", { purpose: "Checking case D-1" });
      expect(r.status).toBe(500);
      expect(JSON.stringify(r.body)).not.toContain("Demo a");
    } finally {
      await pool.query("ALTER TABLE raise112.audit_event DROP CONSTRAINT tmp_leads");
    }
  });

  it("only the investigating officer and supervisor, only in their own work; refusals are recorded and ask nobody", async () => {
    const id = await incident();
    const allowed = { leads: ["investigating_officer", "supervisor"], cameras: ["dispatcher", "investigating_officer", "supervisor", "command_centre"] };
    for (const what of ["leads", "cameras"] as const) for (const role of RAISE_ROLES) {
      asked = [];
      const r = await post(id, what, what === "leads" ? { purpose: "Checking case D-1" } : {}, role);
      if (allowed[what].includes(role)) expect(r.status, `${role} ${what}`).toBe(200);
      else {
        expect(r.status, `${role} ${what}`).toBe(role === "administrator" ? 404 : 403);
        expect(asked).toEqual([]);
        expect(await lastAudit()).toMatchObject({ outcome: "DENIED", actor_id: `user-${role}`, action: what === "leads" ? "LEADS_VIEW" : "CAMERAS_VIEW" });
      }
    }
    expect((await post(id, "leads", { purpose: "Checking case D-1" }, "supervisor", ["ts.com_other"])).status).toBe(404);
  });

  it("names nobody while fewer than two things are known, and asks no source", async () => {
    data.offenders = [person("a", 100)];
    for (const [facts, x] of [[{}, {}], [{}, { category: null }], [{ offender_count: "2" }, {}], [{ vehicle_type: "car", weapon_type: "knife" }, { category: null }], [BIKE, { category: "other", place: null }]] as const) {
      const l = await leads(await incident(facts, x));
      expect([l.state, l.leads]).toEqual([facts === BIKE ? "NO_PLACE" : "TOO_LITTLE", []]);
      await pool.query("DELETE FROM raise112.incident");
    }
    expect(asked).toEqual([]);
  });

  it("a removed fact no longer matches", async () => {
    data.offenders = [person("a", 9000, { mo: [], vehicleTypes: ["car"] })];
    const id = await incident();
    expect(order(await leads(id))).toEqual([["a", 40]]);
    await pool.query("UPDATE raise112.incident_fact SET status = 'REMOVED', decided_by = 'x' WHERE incident_id = $1 AND name = 'weapon_type'", [id]);
    expect((await leads(id)).leads).toEqual([]);
  });

  it("leaves out whoever was in custody, and says how many", async () => {
    data.offenders = [person("in", 900, { custody: "custody" }), person("later", 900, { releasedOn: day(-1) }), person("out", 900, { releasedOn: day(0) })];
    const l = await leads(await incident());
    expect([l.leads.map((x) => x.recordId), l.total, l.inCustody]).toEqual([["out"], 1, 2]);
  });

  it("one person once, by the best record; at most ten, and the number of all", async () => {
    data.offenders = [person("x1", 900, { personRef: "P-same", weapons: [] }), person("x2", 900, { personRef: "P-same" }), ...Array.from({ length: 11 }, (_, i) => person(`n${i}`, 6000))];
    const l = await leads(await incident());
    expect(l.leads[0].recordId).toBe("x2");
    expect(l.leads.filter((x) => x.personRef === "P-same")).toHaveLength(1);
    expect([l.leads.length, l.total]).toEqual([10, 12]);
  });

  it("a vague place gives no distance points; a silent source is told apart from no leads", async () => {
    data.offenders = [person("a", 100), { ...person("bad", 1), confidence: 7 }];
    const l = await leads(await incident(undefined, { place: { text: "x", ...SCENE, accuracyM: 1000 } }));
    expect([order(l), l.leads[0].distanceM, l.source!.rejected]).toEqual([[["a", 80]], null, 1]);
    data.offenders = "down";
    await pool.query("DELETE FROM raise112.incident");
    expect(await leads(await incident())).toMatchObject({ state: "OK", source: { status: "unavailable" }, leads: [] });
  });
});

describe("cameras (FR-08, FR-09)", () => {
  it("ranks by distance, view, direction, kind and state, with reasons; faulty ones last (AC-08-1, AC-09-1, AC-09-2)", async () => {
    data.cameras = [
      camera("scene", 30, 0, { facingDeg: 180, viewM: 60 }), // 30 + 10 (too close to tell the side) + 10
      camera("sees", 90, 90, { facingDeg: 270, viewM: 60, kind: "junction" }), // 25 + 25 + 10 + 10
      camera("away", 91, 180, { facingDeg: 180, viewM: 60 }), // 25 + 0 + 10
      camera("way", 300, 100, { facingDeg: 280, viewM: 60, kind: "anpr" }), // 8 + 0 (too far to see) + 25 + 10 + 10
      camera("old", 240, 180, {}, 2 * 3_600_000), // 15 + 10 + 0
      camera("broken", 80, 90, { working: false, facingDeg: 270, viewM: 60, kind: "anpr" }), // 95, but last
      camera("way-far", 1900, 75), // 0 + 10 + 25 + 10
      camera("far", 700, 180), camera("too-far", 2100, 90),
    ];
    const c = await cameras(await incident({ ...BIKE, direction: "towards east" }));
    expect(c.direction).toBe("E");
    expect(c.cameras.map((x) => [x.id, x.points, x.where])).toEqual([["sees", 95, "100"], ["way", 53, "500"], ["scene", 50, "SCENE"], ["way-far", 45, "WAY"], ["away", 35, "100"], ["old", 25, "250"], ["broken", 95, "100"]]);
    expect(c.cameras.at(-1)!.working).toBe(false);
    expect(c.rings).toEqual([{ radiusM: 100, cameras: 4, working: 3 }, { radiusM: 250, cameras: 5, working: 4 }, { radiusM: 500, cameras: 6, working: 5 }]);
    expect(asked[0].body.location.radiusM).toBe(2000);
    expect(await lastAudit()).toMatchObject({ action: "CAMERAS_VIEW", detail: { direction: "E", cameras: 7 } });
  });

  it("an officer can choose or take away the direction; without one only 500 m counts", async () => {
    data.cameras = [camera("east", 900, 90), camera("north", 900, 0), camera("near", 400, 90)];
    const id = await incident({ ...BIKE, direction: "east" });
    const ids = async (body: object) => (await cameras(id, body)).cameras.map((c) => c.id);
    expect(await ids({})).toEqual(["near", "east"]);
    expect((await ids({ direction: "N" })).sort()).toEqual(["near", "north"]);
    expect(await ids({ direction: null })).toEqual(["near"]);
    expect(asked.at(-1)!.body.location.radiusM).toBe(500);
    expect((await post(id, "cameras", { direction: "up" })).status).toBe(400);
  });

  it("a vague or missing place and a silent source are said, not shown as no cameras", async () => {
    data.cameras = [camera("a", 200, 0)];
    const at = async (place: object | null) => {
      await pool.query("DELETE FROM raise112.incident");
      return cameras(await incident(BIKE, { place }));
    };
    expect((await at(null)).state).toBe("NO_PLACE");
    for (const place of [{ text: "x", ...SCENE }, { text: "x", ...SCENE, accuracyM: 500 }]) expect(await at(place)).toMatchObject({ state: "ROUGH", cameras: [] });
    expect(asked).toEqual([]);
    expect((await at({ text: "x", ...SCENE, accuracyM: 150 })).rings.map((r) => r.cameras)).toEqual([null, 1, 1]);
    data.cameras = "down";
    expect(await at({ text: "x", ...SCENE, accuracyM: 40 })).toMatchObject({ source: { status: "unavailable" }, rings: [{ cameras: null }, { cameras: null }, { cameras: null }] });
  });

  it("asks for recordings from half an hour before the call, never of the future", async () => {
    const { footage } = await cameras(await incident());
    expect(Date.parse(footage.from)).toBe(NOW - 30 * 60_000);
    expect(Date.parse(footage.to)).toBeLessThanOrEqual(Date.now());
  });

  it("reads a direction only from words of the compass", () => {
    const said = { "towards north": "N", "North-East": "NE", southwest: "SW", "going west side": "W", eastward: "E", eastbound: "E", flyover: null, "East Marredpally": null, "north gate": null };
    for (const [words, d] of Object.entries(said)) expect(directionOf(words), words).toBe(d);
    expect(directionOf(undefined)).toBeNull();
    for (const deg of [0, 90, 200, 359]) expect(Math.abs(((bearing(SCENE, offset(SCENE, 1000, deg)) - deg + 540) % 360) - 180)).toBeLessThan(0.5);
  });
});
