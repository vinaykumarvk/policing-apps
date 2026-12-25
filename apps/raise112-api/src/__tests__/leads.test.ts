// RAISE-112 P07: suspect leads (FR-07) and cameras (FR-08, FR-09), against points worked out by hand. Real Postgres; the
// sources answer over the real contract.
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import { SOURCE_IDS, type SourceConfigs } from "@puda/api-integrations";
import { offset } from "../../../raise112-simulator/src/data";
import { RAISE_ROLES } from "../access";
import { writeAudit } from "../audit";
import { buildRaiseApp } from "../app";
import { saveIncident } from "../incidents";
import { findCameras, type Cameras } from "../leads/cameras";
import { bearing, directionOf } from "../leads/direction";
import { findSuspects, LEAD_NOTICE, type Leads } from "../leads/suspects";
import type { Subject } from "../risk/findings";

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
      person("method", 4000, { categories: ["robbery"], weapons: ["Knife"] }), // 25 + 15 + 10 + 4
    ];
    const l = await leads(await incident());
    expect(order(l)).toEqual([["best", 100], ["far", 80], ["car", 67], ["method", 54]]);
    expect(l.leads[0].reasons.map((r) => [r.part, r.value])).toEqual([["category", "chain_snatching"], ["method", "two on a motorcycle"], ["vehicle", "motorcycle"], ["weapon", "knife"], ["distance", "900"], ["history", "3"]]);
    expect(l.leads[2].differs).toEqual([{ part: "vehicle", value: "car" }]); // no weapon on record is not a different weapon
    expect(l.leads[3].differs).toEqual([{ part: "category", value: "robbery" }]);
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
      person("one-fact-twice", 10, { ...unlike, ...context, mo: ["two on a motorcycle"], vehicleTypes: ["motorcycle"] }),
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
      const values = [["Hindu", "SC", "male", "x"], ["Muslim", "OBC", "female", "y"], ["Christian", "ST", "other", "z"]];
      data.offenders = people().map((p, i) => ({ ...p, data: { ...p.data, ...Object.fromEntries(secret.map((k, n) => [k, values[(i + turn) % 3][[0, 1, 2, 1, 2, 1][n]]])), name: ["Aa", "Zz", "Mm"][(i + turn) % 3] } }));
      const l = await leads(id);
      expect(l.leads.map((x) => ({ ...x, name: "" }))).toEqual(plain.leads.map((x) => ({ ...x, name: "" })));
      expect(JSON.stringify(l)).not.toMatch(/Hindu|Muslim|Christian|"SC"|"OBC"|"ST"|male|religion|caste|gender|community/);
    }
  });

  it("needs a reason, and records who looked, why, and whose names were shown (AC-07-5)", async () => {
    data.offenders = [person("a", 900)];
    const id = await incident();
    for (const purpose of ["a    ", "", "reason\u0000x", "\u200b\u200b\u200b\u200b\u200b", ". . . . ."]) expect((await post(id, "leads", { purpose })).status, JSON.stringify(purpose)).toBe(400);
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
    for (const [facts, x] of [[{}, {}], [{}, { category: null }], [{ offender_count: "2" }, {}], [{ vehicle_type: "car", weapon_type: "knife" }, { category: null }], [BIKE, { category: "other" }], [{ ...BIKE, weapon_type: "knife" }, { place: null }]] as const) {
      const l = await leads(await incident(facts, x));
      expect([l.state, l.leads]).toEqual(["place" in x ? "NO_PLACE" : "TOO_LITTLE", []]);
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
    data.offenders = [person("in", 900, { custody: "custody" }), person("later", 900, { releasedOn: day(-1), custody: "free" }), person("out", 900, { releasedOn: day(0) })];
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
      camera("sees", 90, 90, { facingDeg: 270, viewM: 130, kind: "junction" }), // 25 + 25 + 25 (east) + 10 + 10
      camera("away", 91, 180, { facingDeg: 180, viewM: 60 }), // 25 + 0 + 10
      camera("way", 300, 100, { facingDeg: 280, viewM: 60, kind: "anpr" }), // 8 + 0 (too far to see) + 25 + 10 + 10
      camera("old", 240, 180, {}, 2 * 3_600_000), // 15 + 10 + 0
      camera("broken", 80, 90, { working: false, facingDeg: 270, viewM: 60, kind: "anpr" }), // 25 + 10 (may be too far) + 25 + 10 + 10, but last
      camera("way-far", 1900, 75), // 0 + 10 + 25 + 10
      camera("far", 700, 180), camera("too-far", 2100, 90),
    ];
    const c = await cameras(await incident({ ...BIKE, direction: "towards east" }));
    expect(c.direction).toBe("E");
    expect(c.cameras.map((x) => [x.id, x.points, x.where])).toEqual([["sees", 95, "100"], ["way", 53, "500"], ["scene", 50, "SCENE"], ["way-far", 45, "WAY"], ["away", 35, "100"], ["old", 25, "250"], ["broken", 80, "100"]]);
    expect(c.cameras.at(-1)!.working).toBe(false);
    expect(c.rings).toEqual([{ radiusM: 100, cameras: 4, working: 3 }, { radiusM: 250, cameras: 5, working: 4 }, { radiusM: 500, cameras: 6, working: 5 }]);
    expect(asked.map((a) => a.body.location.radiusM)).toEqual([500, 2000]); // asked apart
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
    const vague = await leads(await (await pool.query("DELETE FROM raise112.incident"), incident(undefined, { place: { text: "x", ...SCENE, accuracyM: 3000 } })));
    expect([vague.state, asked]).toEqual(["ROUGH", []]);
    expect((await at({ text: "x", ...SCENE, accuracyM: 150 })).rings.map((r) => r.cameras)).toEqual([null, 1, 1]);
    data.cameras = "down";
    expect(await at({ text: "x", ...SCENE, accuracyM: 40 })).toMatchObject({ source: { status: "unavailable" }, rings: [{ cameras: null }, { cameras: null }, { cameras: null }] });
  });

  it("asks for recordings from half an hour before to a quarter after the call", async () => {
    const { footage } = await cameras(await incident());
    expect(Date.parse(footage.from)).toBe(NOW - 30 * 60_000);
    expect(Date.parse(footage.to)).toBe(NOW + 15 * 60_000);
  });

  it("reads a direction only from words of the compass", () => {
    const said = { "towards north": "N", "North-East": "NE", southwest: "SW", "going west side": "W", eastward: "E", eastbound: "E", "south to east": "E", "to the west": "W", "from south to north east": "NE", "not towards north": null, "from north": null, "away from south": null, "fled from the east": null, "went from west": null, "fled from the east to west": "W", "ran away north": "N", "close to south": null, "next to the east side": null, flyover: null, "East Marredpally": null, "north gate": null };
    for (const [words, d] of Object.entries(said)) expect(directionOf(words), words).toBe(d);
    expect(directionOf(undefined)).toBeNull();
    for (const deg of [0, 90, 200, 359]) expect(Math.abs(((bearing(SCENE, offset(SCENE, 1000, deg)) - deg + 540) % 360) - 180)).toBeLessThan(0.5);
  });
});

// Straight on the functions, at fixed times.
describe("what a record or a camera really says", () => {
  const AT = Date.parse("2026-12-20T18:35:00Z"); // 00:05 on the 21st in India
  const LATER = AT + 40 * DAY;
  const fact = (name: string, value: string) => ({ name, value, status: "STATED", quote: "x", origin: "RULES" });
  const subject = (facts: Record<string, string>, x: { category?: string; accuracyM?: number } = {}) =>
    ({ incidentId: "i", sourceRef: "r", receivedAt: AT, place: { text: "x", ...SCENE, accuracyM: x.accuracyM ?? 40 }, known: { category: { category: x.category ?? "chain_snatching", origin: "RULES" }, facts: Object.entries(facts).map(([n, v]) => fact(n, v)) } }) as unknown as Subject;
  const KNIFE = { weapon_type: "knife" };
  const names = (l: Leads) => l.leads.map((x) => x.recordId);
  const old = (r: Row, days: number) => ({ ...r, recordTime: new Date(NOW - days * DAY).toISOString() });
  const find = (facts: Record<string, string>, rows: Row[], x = {}) => {
    data.offenders = rows;
    return findSuspects(cfgs, subject(facts, x), LATER);
  };

  it("the newest record says where a person is, also when it is about another crime or place", async () => {
    const same = { personRef: "P-1" };
    const other = { ...same, categories: ["stalking"], mo: [], weapons: [], vehicleTypes: [] };
    expect(await find(KNIFE, [old(person("free", 900, same), 9), old(person("arrest", 20_000, { ...other, custody: "custody" }), 1)])).toMatchObject({ leads: [], inCustody: 1 });
    expect(await find(KNIFE, [old(person("jail", 900, { ...same, custody: "custody" }), 900), old(person("now", 900, { ...other, custody: "free" }), 1)])).toMatchObject({ total: 1, inCustody: 0, leads: [{ context: { custody: "free" } }] });
    expect((await find(KNIFE, [old(person("x", 900, same), 1), old(person("y", 900, { ...other, custody: "bail" }), 1)])).leads[0].context.custody).toBe("unknown");
    expect(names(await find(KNIFE, [person("u", 900, { custody: "unknown" })]))).toEqual(["u"]);
  });
  it("custody at the time of the call goes by the date in India; days since release count to today", async () => {
    const l = await find(KNIFE, [person("day-before", 900, { releasedOn: "2026-12-20" }), person("same-day", 900, { releasedOn: "2026-12-21" }), person("after", 900, { releasedOn: "2026-12-22" })]);
    expect(l.leads.map((x) => [x.recordId, x.context.daysSinceRelease])).toEqual([["day-before", 41], ["same-day", 40]]);
    expect(l.inCustody).toBe(1);
  });
  it("without a helmet is not with one", async () => {
    const helmet = person("h", 900, { categories: ["robbery"], mo: ["Helmet kept on"], weapons: [] });
    for (const [words, found] of [["wearing a helmet", ["h"]], ["black helmet", ["h"]], ["man without a helmet, face visible", []], ["no helmet", []], ["he wasn't wearing a helmet", []], ["helmet in his hand", []], ["he doesn\u2019t have a helmet", []], ["helmet on the handlebar", []], ["wearing helmet so face not visible", ["h"]], ["could not see his face because of the helmet", ["h"]], ["helmet and sped off", ["h"]], ["helmet never removed", ["h"]], ["never took off his helmet", ["h"]], ["helmet on his head", ["h"]],
      ["did not wear a helmet", []], ["never wears a helmet", []], ["no mask or helmet", []], ["without mask or helmet", []], ["without mask and helmet", []], ["not wearing a mask or helmet", []], ["helmet was not worn", []],
      ["no mask, helmet on", ["h"]], ["no mask and helmet kept on", ["h"]], ["did not remove his helmet", ["h"]]] as const)
      expect(names(await find({ offender_description: words }, [helmet], { category: "robbery" })), words).toEqual(found);
  });
  it("reads the spellings sources use, and counts kinds of crime it does not know as unread", async () => {
    const odd = person("odd", 900, { mo: ["2 on motorcycle"], vehicleTypes: ["Two Wheeler"], weapons: ["stick, Knife"] });
    expect((await find({ offender_count: "2", vehicle_type: "Motorcycle", weapon_type: "Knife" }, [odd])).leads[0].reasons.map((r) => r.part)).toEqual(["category", "method", "vehicle", "weapon", "distance"]);
    expect(names(await find({ weapon_type: "iron rod" }, [person("rod", 900, { weapons: ["Rod"] }), person("pipe", 900, { weapons: ["iron pipe"], mo: [] }), person("rail", 900, { weapons: ["iron knife"] })]))).toEqual(["pipe", "rod"]);
    expect(names(await find({ weapon_type: "country made pistol" }, [person("knife", 900, { weapons: ["country made knife"] }), person("gun", 900, { weapons: ["revolver"] })]))).toEqual(["gun"]);
    for (const [mo, found] of [["Two on a Motor Cycle, helmet kept on", 1], ["two persons on scooty", 1], ["Two men steal parked motorcycle", 0], ["2 thefts of bike", 0], ["two on foot snatch from motorcycle riders", 0], ["two masked men on a motorcycle", 1], ["two men on a black Honda motorcycle", 1]] as const) expect((await find({ offender_count: "2", vehicle_type: "bike" }, [person("m", 900, { mo: [mo] })])).leads[0].reasons.filter((r) => r.part === "method").length, mo).toBe(found);
    expect((await find(KNIFE, [person("s", 900, { categories: ["snatching"] }), person("t", 900, { categories: ["theft", "burglary"] })])).source!.rejected).toBe(1);
  });
  it("other names for the same crime count as unread, other crimes do not", async () => {
    for (const [call, name, unread] of [["bodily_offence", "assault", 1], ["bodily_offence", "Grievous Hurt", 1], ["sexual_harassment", "molestation", 1], ["murder", "homicide", 1], ["robbery", "BNS 309", 1], ["murder", "theft", 0], ["bodily_offence", "gambling", 0]] as const)
      expect((await find(KNIFE, [person("p", 900, { categories: [name] })], { category: call })).source!.rejected, name).toBe(unread);
  });
  it("a kind of crime known only from the cases counts and is not called different", async () => {
    const [l] = (await find(KNIFE, [person("c", 900, { categories: ["robbery"], cases: [{ category: "chain_snatching", count: 5 }] })])).leads;
    expect([l.points, l.differs]).toEqual([60, []]);
  });
  it("one man on a motorcycle is not the method of two", async () => {
    expect((await find({ offender_count: "1", vehicle_type: "motorcycle" }, [person("a", 900)])).basis.method).toBeNull();
  });
  it("people from outside the distance asked stay out, null and odd characters do no harm", async () => {
    const odd = person("odd", 900, { releasedOn: null, personRef: "P\u0000odd" });
    const l = await find(KNIFE, [person("far", 200_000), odd]);
    expect(l.leads.map((x) => x.personRef)).toEqual(["Podd"]);
  });
  it("many records of one person, or of many, do not hold up the server", async () => {
    const rows = Array.from({ length: 8000 }, (_, i) => person(`r${i}`, 900, i % 2 ? { personRef: "NA" } : {}));
    data.offenders = rows.map((r) => ({ ...r, data: { personRef: r.data.personRef, name: "x", categories: r.data.categories, weapons: r.data.weapons, custody: "free" } })) as Row[];
    const from = performance.now();
    expect((await findSuspects(cfgs, subject(KNIFE), LATER)).total).toBe(4001);
    expect(performance.now() - from).toBeLessThan(3000);
  });
  it("distance points only when they hold for the whole error of the place", async () => {
    const near = async (accuracyM: number) => (await find(KNIFE, [person("a", 900)], { accuracyM })).leads[0].reasons.find((r) => r.part === "distance")?.points;
    expect([await near(100), await near(101), await near(1000)]).toEqual([10, 7, undefined]);
  });

  const cams = (rows: Row[], accuracyM = 40, facts = {}) => {
    data.cameras = rows;
    return findCameras(cfgs, subject(facts, { accuracyM }), undefined);
  };
  const view = async (metres: number, x: object, accuracyM = 40) => (await cams([camera("c", metres, 90, x)], accuracyM)).cameras[0].reasons.find((r) => r.part === "view")!.value;
  it("says that a camera sees the scene, or does not, only when that is sure", async () => {
    expect(await view(90, { facingDeg: 270, viewM: 130 })).toBe("yes");
    expect(await view(90, { facingDeg: 270, viewM: 129 })).toBe("unknown");
    expect(await view(90, { facingDeg: 270 - 20, viewM: 200 })).toBe("unknown");
    expect(await view(95, { facingDeg: 270, viewM: 60 })).toBe("unknown"); // the scene may be 40 m nearer
    expect(await view(450, { facingDeg: 270, viewM: 60 }, 400)).toBe("unknown");
    expect(await view(150, { facingDeg: 270, viewM: 60 })).toBe("no");
    expect(await view(90, { facingDeg: 270 - 60, viewM: 100 })).toBe("unknown"); // 45 degrees and the error of the place
    expect(await view(90, { facingDeg: 90, viewM: 100 })).toBe("no");
  });
  it("a rough place does not make every camera one at the scene; ring and count agree at the edge", async () => {
    expect((await cams([camera("c", 390, 0)], 400)).cameras[0].where).toBe("500");
    expect((await cams([camera("c", 60, 0)], 70)).cameras[0].where).toBe("SCENE");
    const edge = await cams([camera("c", 100.4, 0)]);
    expect([edge.cameras[0].where, edge.rings[0].cameras]).toEqual(["100", 1]);
  });
  it("30 degrees to either side is the way out", async () => {
    const c = await cams([camera("in", 900, 28), camera("out", 900, 33)], 40, { direction: "north" });
    expect(c.cameras.map((x) => x.id)).toEqual(["in"]);
  });
  it("a faulty camera at the scene is listed even beside many that work", async () => {
    const c = await cams([...Array.from({ length: 45 }, (_, i) => camera(`w${i}`, 300, i * 8)), camera("faulty", 20, 0, { working: false })]);
    expect([c.cameras.length, c.cameras.at(-1)!.id, c.total]).toEqual([41, "faulty", 46]);
  });
});

it("a failed audit record does not put the reason or the names of records into the error", async () => {
  await pool.query("ALTER TABLE raise112.audit_event ADD CONSTRAINT tmp_err CHECK (action <> 'LEADS_VIEW') NOT VALID");
  try {
    const e = await writeAudit(pool, { actorId: "u", roles: [], action: "LEADS_VIEW", entityType: "incident", outcome: "ALLOWED", purpose: "About Demo Person", detail: { people: ["P-a"] } }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).toMatchObject({ code: "23514" });
    expect(JSON.stringify(e, Object.getOwnPropertyNames(e))).not.toMatch(/Demo Person|P-a/);
  } finally {
    await pool.query("ALTER TABLE raise112.audit_event DROP CONSTRAINT tmp_err");
  }
});

it("a connection lost while writing the audit record counts as the database being away", async () => {
  const lost = { query: () => Promise.reject(new Error("Connection terminated unexpectedly")) } as unknown as typeof pool;
  await expect(writeAudit(lost, { actorId: "u", roles: [], action: "X", entityType: "incident", outcome: "ALLOWED" })).rejects.toMatchObject({ code: "08006" });
});

it("the page's mark changes with what a search rests on, and only then", async () => {
  const id = await incident({ ...BIKE, weapon_type: "knife", direction: "east" });
  const marks = async () => (await app.inject({ method: "POST", url: `/api/v1/incidents/${id}/view`, headers: { authorization: `Bearer ${await mintTestAccessToken({ audience: "raise112", sub: "user-supervisor", username: "s", roles: ["supervisor"], tenant: "telangana-police", nodes: [AREA] })}` }, payload: {} })).json().about;
  const first = await marks();
  expect(first).toMatchObject({ leads: (await leads(id)).about, cameras: (await cameras(id)).about });
  await pool.query("INSERT INTO raise112.incident_fact (incident_id, name, value, quote, origin) VALUES ($1, 'landmark', 'temple', 'x', 'RULES')", [id]);
  expect(await marks()).toEqual(first);
  await pool.query("UPDATE raise112.incident_fact SET value = 'west' WHERE incident_id = $1 AND name = 'direction'", [id]);
  expect(await marks()).toMatchObject({ leads: first.leads, cameras: expect.not.stringMatching(first.cameras) });
  await pool.query("UPDATE raise112.incident_fact SET value = 'rod' WHERE incident_id = $1 AND name = 'weapon_type'", [id]);
  expect((await marks()).leads).not.toBe(first.leads);
});
