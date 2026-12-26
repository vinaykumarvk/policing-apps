// RAISE-112 P06: the score, its safety rules, confidence, sources, overrides and rule changes. Real Postgres; the sources
// answer over the real contract.
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import { SOURCE_IDS, type SourceConfigs } from "@puda/api-integrations";
import { offset } from "../../../raise112-simulator/src/data";
import { buildRaiseApp } from "../app";
import { takeCall } from "../intake/intake";
import { DAY } from "../geo/repeats";
import { BANDS, changeRules, colourInUse, mayNotLower, PARTS, scoreOf, type Rules, type ScoreInputs } from "../risk/score";
import { askPending, rescoreOutdated } from "../risk/store";
import { saveUnderstanding } from "../understanding/store";
import { SAFETY_FACTS } from "../understanding/vocabulary";

const AREA = "ts.com_demo";
const SCENE = { latitude: 17.44, longitude: 78.45 };
const NOON = (() => { const d = Math.floor(Date.now() / DAY) * DAY + 6.5 * 3_600_000; return d > Date.now() ? d - DAY : d; })(); // 12:00 in India, within the last day
const EARLIER = new Date(NOON - 60_000).toISOString(); // before the others; the list holds 24 hours, and NOON can be nearly that long ago
let pool: pg.Pool;
let app: FastifyInstance;
let rules: Rules;
type Row = { id: string; recordTime: string; confidence: number; data: Record<string, unknown> };
let data: Record<string, Row[]>;
let broken: Set<string>;
let asked: string[];
let during: (() => Promise<void>) | null;
const row = (id: string, metres: number, daysAgo: number, extra: object): Row => ({ id, recordTime: new Date(NOON - daysAgo * DAY).toISOString(), confidence: 1, data: { ...offset(SCENE, metres, Number(id.replace(/\D/g, "")) * 70), ...extra } });
const cfgs: SourceConfigs = Object.fromEntries(SOURCE_IDS.map((id) => [id, {
  baseUrl: "http://localhost", key: "k", mode: "simulator" as const,
  fetchImpl: (async (u: string) => {
    const source = String(u).split("/").at(-2)!;
    asked.push(source);
    if (source === "units") await during?.();
    return broken.has(source) ? new Response("", { status: 503 }) : new Response(JSON.stringify({ source, records: data[source] ?? [] }));
  }) as typeof fetch,
}]));
const mint = (role: string) => mintTestAccessToken({ audience: "raise112", sub: `user-${role}`, username: role, roles: [role], tenant: "telangana-police", nodes: [AREA] });
const send = async (role: string, method: "GET" | "POST", url: string, payload?: object) => {
  const r = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${await mint(role)}` }, ...(payload ? { payload } : {}) });
  return { status: r.statusCode, body: r.json() };
};
let n = 0;
const call = async (text: string, extra: object = {}) =>
  takeCall(pool, { seq: ++n, ref: `C-${n}`, version: 1, receivedAt: new Date(NOON).toISOString(), channel: "voice", language: "en", text, place: { text: "Demo Market", ...SCENE, accuracyM: 40 }, ...extra }, { area: AREA, ai: false });
const score = async (id: string, role = "dispatcher") => (await send(role, "POST", `/incidents/${id}/view`, {})).body.data.score;
const level = (s: { parts: { part: string; level: string }[] }) => Object.fromEntries(s.parts.map((p) => [p.part, p.level]));
const history = async (id: string) => (await pool.query("SELECT cause, score, band, confidence FROM raise112.incident_score WHERE incident_id = $1 ORDER BY score_id", [id])).rows;
const SNATCH = "Two men on a black motorcycle pulled my gold chain and went towards the flyover. The number ended with 4587. One of them had a knife.";
const ATTACK = "He is hitting my brother with an iron rod right now.";

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL, max: 8 });
  await ensureTestPlatformKey();
  app = await buildRaiseApp({ pool, sources: cfgs, logger: false });
  rules = (await pool.query("SELECT rules FROM raise112.score_rule_version WHERE version = 1")).rows[0].rules;
});
afterAll(async () => {
  await app?.close();
  await pool?.end();
});
beforeEach(async () => {
  [data, broken, asked, during] = [{}, new Set(), [], null];
  await pool.query("DELETE FROM raise112.incident; DELETE FROM raise112.score_rule_version WHERE version > 1");
});

const none = { call_facts_confirmed: 0, location_precision: 0, sources_answered: 0, data_freshness: 0 };
const inputs = (levels: Partial<ScoreInputs["levels"]>, safety: string[] = []): ScoreInputs => ({ levels: Object.fromEntries(PARTS.map((p) => [p, levels[p] ?? null])) as ScoreInputs["levels"], safety, confidence: none });
const quiet = { location: "no_similar_90d", mo: "none", offender: "none", vehicle: "none", time: "ordinary", response: "unit_within_1km" };
const hot = { location: "six_or_more_2km", mo: "repeat_pattern", offender: "relevant_recent_release", vehicle: "linked_to_crime", time: "night_or_isolated", response: "no_unit_within_3km" };

describe("the rules", () => {
  // the approved worked examples (p01/golden.py)
  it.each([
    ["suspicious person, quiet area", { ...quiet, severity: "suspicious_person", threat: "none", victim: "adult_group" }, [], 8, "GREEN"],
    ["chain snatching just reported", { severity: "chain_snatching", threat: "offender_fled_recently", victim: "vulnerable" }, [], 33, "YELLOW"],
    ["and a weapon seen", { severity: "chain_snatching", threat: "weapon_seen", victim: "vulnerable" }, ["weapon_seen"], 51, "ORANGE"],
    ["and a repeat pattern nearby", { severity: "chain_snatching", threat: "weapon_seen", victim: "vulnerable", location: "six_or_more_2km", mo: "repeat_pattern", time: "matches_past_pattern" }, ["weapon_seen"], 64, "ORANGE"],
    ["and vehicle, release and no unit", { ...hot, severity: "chain_snatching", threat: "weapon_seen", victim: "vulnerable", time: "matches_past_pattern" }, ["weapon_seen"], 84, "RED"],
    ["armed attack, no history", { ...quiet, severity: "robbery", threat: "attack_in_progress", victim: "vulnerable" }, ["attack_in_progress"], 76, "RED"],
    ["being followed now, all sources down", { severity: "stalking", threat: "offender_nearby", victim: "vulnerable" }, ["being_followed_now"], 51, "ORANGE"],
    ["worst case", { ...hot, severity: "murder", threat: "attack_in_progress", victim: "vulnerable" }, ["attack_in_progress"], 100, "RED"],
  ])("%s", (_name, levels, safety, points, band) => {
    const r = scoreOf(rules, inputs(levels, safety));
    expect([r.score, r.band]).toEqual([points, band]);
    expect(scoreOf(rules, inputs(levels, safety))).toEqual(r); // AC-RISK-7
  });

  it("each danger to life alone is Red and each serious threat at least Orange, under any allowed bands (AC-RISK-3)", () => {
    const strict = changeRules(rules, { weights: rules.weights, bands: { YELLOW: 40, ORANGE: 80, RED: 95 } }) as Rules;
    for (const r of [rules, strict]) {
      for (const f of SAFETY_FACTS) {
        const x = scoreOf(r, inputs({}, [f]));
        expect(x.band, f).toBe(["weapon_seen", "being_followed_now", "offender_threatening"].includes(f) ? "ORANGE" : "RED");
        expect(x.floor).toMatchObject({ facts: [f], raised: true });
      }
    }
  });

  it("confidence is not high while the threat is unknown", () => {
    const all = { call_facts_confirmed: 1, location_precision: 1, sources_answered: 1, data_freshness: 1 };
    expect(scoreOf(rules, { ...inputs({ severity: "robbery" }), confidence: all })).toMatchObject({ confidence: 69, confidenceBand: "MEDIUM" });
    expect(scoreOf(rules, { ...inputs({ threat: "none" }), confidence: all })).toMatchObject({ confidence: 100, confidenceBand: "HIGH" });
  });

  it("weights must total 100 and colours stay in order (AC-RISK-6)", () => {
    const bands = { YELLOW: 26, ORANGE: 51, RED: 76 };
    expect(changeRules(rules, { weights: { ...rules.weights, threat: 21 }, bands })).toBe("WEIGHTS_NOT_100");
    expect(changeRules(rules, { weights: { ...rules.weights, threat: 26, mo: 4, severity: 25 }, bands })).toMatchObject({ weights: { threat: 26 } });
    for (const b of [{ ...bands, YELLOW: 0 }, { ...bands, ORANGE: 26 }, { ...bands, RED: 101 }]) expect(changeRules(rules, { weights: rules.weights, bands: b })).toBe("BANDS_OUT_OF_ORDER");
  });

  it("only danger to life holds the colour at Red, not a Red from points or a serious threat", () => {
    const floor = (band: "RED" | "ORANGE") => ({ id: "x", band, facts: ["f"], raised: false });
    expect(BANDS.map((b) => mayNotLower(floor("RED"), b))).toEqual([true, true, true, false]);
    expect(mayNotLower(floor("RED"), null)).toBe(false);
    for (const b of BANDS) expect(mayNotLower(floor("ORANGE"), b) || mayNotLower(null, b)).toBe(false);
  });

  it("an officer's lower colour ends when the danger grows; a higher one always stands", () => {
    const low = { band: "YELLOW" as const, calculatedBand: "ORANGE" as const, safetyFacts: ["weapon_seen"] };
    expect(colourInUse("ORANGE", ["weapon_seen"], low)).toEqual({ band: "YELLOW", lapsed: false });
    expect(colourInUse("RED", ["weapon_seen"], low)).toEqual({ band: "RED", lapsed: true });
    expect(colourInUse("ORANGE", ["weapon_seen", "being_followed_now"], low)).toEqual({ band: "ORANGE", lapsed: true });
    // raised: a minimum that never ends by itself
    const up = { band: "ORANGE" as const, calculatedBand: "GREEN" as const, safetyFacts: [] };
    expect(colourInUse("RED", ["attack_in_progress"], up)).toEqual({ band: "RED", lapsed: false });
    expect(colourInUse("GREEN", [], up)).toEqual({ band: "ORANGE", lapsed: false });
    expect(colourInUse("GREEN", [], { band: "RED", calculatedBand: "GREEN", safetyFacts: [] })).toEqual({ band: "RED", lapsed: false });
  });
});

describe("the score of a call", () => {
  it("is there with the call itself, before any source has answered (AC-RISK-1)", async () => {
    const id = await call(SNATCH);
    const s = await score(id);
    expect(asked).toEqual([]);
    expect(s).toMatchObject({ band: "ORANGE", inUse: "ORANGE", score: 51, asking: true, floor: { id: "SERIOUS_THREAT", facts: ["weapon_seen"], raised: true }, sources: [], ruleVersion: 1 });
    expect(level(s)).toMatchObject({ severity: "chain_snatching", threat: "weapon_seen", vehicle: "described", location: null, mo: null, offender: null, response: null });
  });

  it("an attack in a place with no history and every source down is Red, and names the rule (ACC-E2E-2)", async () => {
    broken = new Set(SOURCE_IDS);
    const id = await call(ATTACK);
    await askPending(pool, cfgs);
    const s = await score(id);
    expect(s).toMatchObject({ band: "RED", floor: { id: "LIFE_DANGER", raised: true } });
    expect(s.sources.every((x: { status: string }) => x.status === "unavailable")).toBe(true);
    expect(s.confidenceBand).toBe("LOW");
  });

  it("the sources add what they know, worked out by hand", async () => {
    const mo = ["two on a motorcycle"];
    data = {
      calls112: [row("c1", 500, 3, { category: "chain_snatching", mo }), row("c2", 1900, 80, { category: "chain_snatching", mo: ["x"] }), row("c3", 2100, 3, { category: "chain_snatching", mo }), row("c4", 100, 3, { category: "robbery", mo })],
      cctns: [1, 2, 3].map((i) => row(`f${i}`, 400 * i, 10 * i + 0.3 * i, { category: "Chain Snatching", firNo: `${i}`, precision: "exact", stationPath: "ts.a", mo })),
      offenders: [
        row("o1", 900, 1, { personRef: "p1", name: "Demo One", categories: ["chain_snatching"], mo, custody: "free", releasedOn: new Date(NOON - 10 * DAY).toISOString().slice(0, 10) }),
      ],
      vehicles: [row("v1", 9000, 0, { registration: "TS09XX4587", type: "motorcycle", colour: "black", linkedToCrime: true })],
      units: [row("u1", 2500, 0, { callSign: "a", type: "car", status: "free" }), row("u2", 100, 0, { callSign: "b", type: "car", status: "busy" })],
    };
    data.units.forEach((u) => (u.recordTime = new Date().toISOString()));
    const id = await call(SNATCH);
    expect(await askPending(pool, cfgs)).toBe(1);
    const s = await score(id);
    // calls 2 and FIRs 3 within 2 km may be the same crimes: 3 are counted, not 5
    expect(level(s)).toEqual({ severity: "chain_snatching", threat: "weapon_seen", location: "three_to_five_2km", mo: "repeat_pattern", offender: "relevant_recent_release", vehicle: "linked_to_crime", time: "ordinary", victim: null, response: "unit_within_3km" });
    // 15 + 16 + 7 + 10 + 10 + 5 + 0 + 0 + 2.5 = 65.5
    expect([s.sum, s.score, s.band, s.asking]).toEqual([66, 66, "ORANGE", false]);
    expect((await history(id)).map((h) => h.cause)).toEqual(["CALL", "SOURCES"]);
    expect(JSON.stringify((await pool.query("SELECT * FROM raise112.incident_source")).rows)).not.toMatch(/Demo One|p1|TS09/);
  });

  it("release from jail alone, another kind of crime, or a person in custody adds nothing (AC-07-4)", async () => {
    const released = new Date(NOON - 3 * DAY).toISOString().slice(0, 10);
    const person = (id: string, extra: object) => row(id, 500, 1, { personRef: id, name: "Demo", categories: ["chain_snatching"], mo: ["two on a motorcycle"], custody: "free", releasedOn: released, ...extra });
    data = { offenders: [person("a1", { mo: ["y"], vehicleTypes: ["car"] }), person("a2", { categories: ["robbery"] }), person("a3", { custody: "custody" }), { ...person("a4", {}), data: { ...person("a4", {}).data, ...offset(SCENE, 3500, 0) } }] };
    const id = await call(SNATCH);
    await askPending(pool, cfgs);
    expect(level(await score(id)).offender).toBe("none");
  });

  it("a source that fails lowers confidence and never the score; what it said before stays (AC-RISK-4)", async () => {
    data = { calls112: [1, 2, 3, 4, 5, 6].map((i) => row(`c${i}`, 300 * i, 7 * i + 0.13 * i, { category: "robbery", mo: ["x"] })) };
    const text = "Someone robbed me of my phone and ran away.";
    broken = new Set(["cctns", "units"]);
    const id = await call(text);
    const before = await score(id);
    await askPending(pool, cfgs);
    const partly = await score(id);
    expect(level(partly).location).toBe("six_or_more_2km");
    expect(partly.sum).toBeGreaterThan(before.sum);
    broken = new Set(SOURCE_IDS);
    await pool.query("UPDATE raise112.incident SET ask_at = now()");
    await askPending(pool, cfgs);
    const after = await score(id);
    expect(after.sum).toBe(partly.sum);
    broken = new Set();
    await pool.query("UPDATE raise112.incident SET ask_at = now()");
    await askPending(pool, cfgs);
    const all = await score(id);
    expect(all.confidence).toBeGreaterThan(after.confidence);
    // nothing similar known from one source while the other is silent is not "no similar crime"
    broken = new Set(["cctns"]);
    data = {};
    const other = await call(text);
    await askPending(pool, cfgs);
    expect(level(await score(other)).location).toBeNull();
  });

  it("only failed sources are asked again: quickly at first, then every five minutes for a day", async () => {
    broken = new Set(["units"]);
    const id = await call(SNATCH);
    const waits: number[] = [];
    for (let round = 0; round < 6; round++) {
      asked = [];
      await pool.query("UPDATE raise112.incident SET ask_at = now()");
      await askPending(pool, cfgs);
      if (round > 0) expect(asked).toEqual(["units"]);
      waits.push(Number((await pool.query("SELECT extract(epoch FROM ask_at - clock_timestamp()) AS s FROM raise112.incident")).rows[0].s));
      expect((await score(id)).asking).toBe(round < 3);
    }
    expect(waits.map((w) => Math.round(w / 10) * 10)).toEqual([20, 40, 60, 300, 300, 300]);
    await pool.query("UPDATE raise112.incident SET ask_at = now(), received_at = now() - interval '25 hours'");
    await askPending(pool, cfgs);
    expect((await pool.query("SELECT ask_at FROM raise112.incident")).rows[0].ask_at).toBeNull();
    // a corrected category starts again at once
    await send("call_taker", "POST", `/incidents/${id}/category`, { category: "robbery" });
    expect((await pool.query("SELECT ask_attempts, asking FROM raise112.incident")).rows[0]).toEqual({ ask_attempts: 0, asking: true });
  });

  it("patrols are asked again while the incident is fresh, and old positions leave the score", async () => {
    const near = () => (data = { units: [{ ...row("u1", 300, 0, { callSign: "a", type: "car", status: "free" }), recordTime: new Date().toISOString() }] });
    near();
    const id = await call(SNATCH, { receivedAt: new Date(Date.now() - 60_000).toISOString() });
    await askPending(pool, cfgs);
    expect(level(await score(id)).response).toBe("unit_within_1km");
    const later = () => pool.query("UPDATE raise112.incident_source SET answered_at = answered_at - interval '11 minutes'; UPDATE raise112.incident SET ask_at = now()");
    // a failed second look keeps the last position while it is still worth something
    broken = new Set(["units"]);
    await pool.query("UPDATE raise112.incident_source SET answered_at = answered_at - interval '5 minutes'; UPDATE raise112.incident SET ask_at = now()");
    await askPending(pool, cfgs);
    expect(level(await score(id)).response).toBe("unit_within_1km");
    broken = new Set();
    data = {};
    asked = [];
    await later();
    await askPending(pool, cfgs);
    expect([asked, level(await score(id)).response]).toEqual([["units"], "no_unit_within_3km"]);
    await pool.query("UPDATE raise112.incident SET received_at = now() - interval '3 hours'");
    asked = [];
    await later();
    await askPending(pool, cfgs);
    expect([asked, level(await score(id)).response]).toEqual([[], null]);
    expect((await pool.query("SELECT ask_at FROM raise112.incident")).rows[0].ask_at).toBeNull();
  });

  it("a slow worker never puts old answers over newer ones", async () => {
    data = { calls112: [1, 2, 3].map((i) => row(`c${i}`, 500 * i, 7 * i, { category: "robbery", mo: ["x"] })) };
    const id = await call(SNATCH);
    during = async () => {
      during = null;
      await send("call_taker", "POST", `/incidents/${id}/category`, { category: "robbery" });
      await askPending(pool, cfgs); // a second worker, faster
      expect(level(await score(id)).location).toBe("three_to_five_2km");
    };
    await askPending(pool, cfgs);
    expect(level(await score(id)).location).toBe("three_to_five_2km");
    expect((await score(id)).asking).toBe(false);
  });

  it("a harmless new fact while every source is down never lowers the score (AC-RISK-4)", async () => {
    data = { calls112: [1, 2, 3, 4, 5, 6].map((i) => row(`c${i}`, 300 * i, 7 * i, { category: "robbery", mo: ["x"] })) };
    const id = await call("Someone robbed me of my phone and ran away.");
    await askPending(pool, cfgs);
    const before = (await score(id)).sum;
    broken = new Set(SOURCE_IDS);
    await send("call_taker", "POST", `/incidents/${id}/facts`, { name: "offender_description", action: "confirm", value: "helmet" });
    await askPending(pool, cfgs);
    expect((await score(id)).sum).toBe(before);
  });

  it("a new call goes before slow repeats of old ones, whatever their colour", async () => {
    await call(ATTACK);
    await pool.query("UPDATE raise112.incident SET ask_attempts = 9, ask_at = now() - interval '1 minute'");
    const fresh = await call("There is a parked car I do not know.");
    await askPending(pool, cfgs, 1);
    expect((await pool.query("SELECT ask_attempts FROM raise112.incident WHERE incident_id = $1", [fresh])).rows[0].ask_attempts).toBe(1);
  });

  it("a colour the officer raised survives a danger that was a mistake", async () => {
    const id = await call("There is a parked car I do not know.");
    expect((await send("supervisor", "POST", `/incidents/${id}/colour`, { band: "ORANGE", reason: "Known trouble spot", seen: { band: "GREEN", inUse: "GREEN", safety: [] } })).status).toBe(200);
    // a colleague who still sees Green cannot undo it unseen
    expect((await send("dispatcher", "POST", `/incidents/${id}/colour`, { band: "YELLOW", reason: "Looks harmless", seen: { band: "GREEN", inUse: "GREEN", safety: [] } })).body.error.code).toBe("SCORE_CHANGED");
    for (const [action, band] of [["confirm", "RED"], ["remove", "ORANGE"]]) {
      await send("call_taker", "POST", `/incidents/${id}/facts`, { name: "attack_in_progress", action });
      expect(await score(id)).toMatchObject({ inUse: band, override: { band: "ORANGE", lapsed: false } });
    }
  });

  it("two workers share the work, and Red goes first", async () => {
    await call("There is a parked car I do not know.");
    const red = await call(ATTACK, { receivedAt: EARLIER });
    const seen: string[] = [];
    during = async () => { seen.push((await pool.query("SELECT incident_id FROM raise112.incident WHERE ask_attempts = 1 ORDER BY risk_rank DESC")).rows.map((x) => x.incident_id).join()); };
    await askPending(pool, cfgs, 1);
    expect(seen).toEqual([red]);
    during = null;
    const c = await pool.connect();
    await pool.query("UPDATE raise112.incident SET ask_at = now()");
    await c.query("BEGIN; SELECT 1 FROM raise112.incident WHERE incident_id = '" + red + "' FOR UPDATE");
    await pool.query("UPDATE raise112.incident SET ask_at = now() WHERE incident_id <> $1", [red]);
    expect(await askPending(pool, cfgs)).toBe(1); // does not wait for the locked one
    await c.query("ROLLBACK");
    c.release();
  });

  it("a fact corrected while the sources answer is not lost, and the sources are asked the new question", async () => {
    const id = await call(SNATCH);
    during = async () => {
      during = null;
      await send("call_taker", "POST", `/incidents/${id}/category`, { category: "robbery" });
    };
    await askPending(pool, cfgs);
    expect(level(await score(id)).severity).toBe("robbery");
    expect(level(await score(id)).location).toBeNull(); // the answer was about chain snatching
    asked = [];
    expect(await askPending(pool, cfgs)).toBe(1);
    expect(asked).toContain("calls112");
    expect(level(await score(id)).location).toBe("no_similar_90d");
  });

  it("every change keeps old, new, cause and time; the audit trail has each (AC-RISK-5)", async () => {
    const id = await call("Someone robbed me of my phone and ran away.");
    await saveUnderstanding(pool, id, 1, "AI", { first: { category: "robbery", confidence: 90 }, second: null, facts: [] }, "x");
    for (const name of ["weapon_seen", "attack_in_progress"]) await send("call_taker", "POST", `/incidents/${id}/facts`, { name, action: "confirm" });
    expect((await score(id)).band).toBe("RED");
    await send("call_taker", "POST", `/incidents/${id}/facts`, { name: "attack_in_progress", action: "remove" });
    expect((await score(id)).band).toBe("ORANGE"); // only an officer's update takes a safety rule away
    const view = (await send("dispatcher", "POST", `/incidents/${id}/view`, {})).body.data.timeline.filter((x: { kind: string }) => x.kind === "SCORE").reverse();
    expect(view.map((x: { body: { cause: string } }) => x.body.cause)).toEqual(["CALL", "FACT", "FACT", "FACT"]);
    expect(view[2].body).toMatchObject({ before: { band: "ORANGE" }, after: { band: "RED" }, cause: "FACT" });
    const audit = await pool.query("SELECT detail FROM raise112.audit_event WHERE entity_id = $1 AND action = 'SCORE_CHANGED' ORDER BY position", [id]);
    expect(audit.rows.map((r) => r.detail.after)).toEqual(view.map((x: { body: { after: object } }) => x.body.after));
  });
});

describe("who sees and changes what", () => {
  it("the number never travels without colour, reasons and confidence; a responder gets the colour only (AC-RISK-2)", async () => {
    const id = await call(SNATCH);
    await pool.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) VALUES ($1, 'user-first_responder', 'first_responder', 'x')", [id]);
    for (const s of [await score(id), (await send("dispatcher", "GET", "/incidents")).body.incidents[0].data.score]) for (const k of ["score", "inUse", "parts", "confidence", "confidenceBand"]) expect(s).toHaveProperty(k);
    const r = (await send("first_responder", "POST", `/incidents/${id}/view`, {})).body.data;
    expect(r.risk).toEqual({ band: "ORANGE", calculated: null, safetyRule: "SERIOUS_THREAT", confidenceBand: expect.any(String) });
    expect(r).not.toHaveProperty("score");
  });

  it("the list puts the most urgent first and notices changes", async () => {
    const red = await call(ATTACK, { receivedAt: EARLIER });
    const calm = await call("There is a parked car I do not know.");
    expect((await send("dispatcher", "GET", "/incidents")).body.incidents.map((i: { incidentId: string }) => i.incidentId)).toEqual([red, calm]);
    const mark = async () => (await send("dispatcher", "GET", "/changes")).body.mark;
    const before = await mark();
    expect(await mark()).toBe(before);
    await send("dispatcher", "POST", `/incidents/${calm}/notes`, { text: "Called back" });
    const after = await mark();
    expect(after).not.toBe(before);
    // a change saved late, with a time before the newest one, is noticed too
    await pool.query("UPDATE raise112.incident SET changed_at = changed_at - interval '1 minute' WHERE incident_id = $1", [red]);
    expect(await mark()).not.toBe(after);
  });

  it("an officer sets another colour with a reason; both are kept; a new danger ends it (AC-RISK-8)", async () => {
    const id = await call(SNATCH);
    const orange = { band: "ORANGE", inUse: "ORANGE", safety: ["weapon_seen"] };
    const set = (role: string, body: object, seen: object = orange) => send(role, "POST", `/incidents/${id}/colour`, { ...body, seen });
    expect((await set("call_taker", { band: "GREEN", reason: "It was a toy knife" })).status).toBe(403);
    expect((await set("dispatcher", { band: "GREEN", reason: "  no " })).status).toBe(400);
    expect((await set("dispatcher", { band: "PURPLE", reason: "long enough" })).status).toBe(400);
    // decided on an older picture: another colour, or a danger that was not on the screen
    for (const seen of [{ ...orange, band: "YELLOW" }, { ...orange, safety: [] }, { ...orange, inUse: "RED" }]) expect((await set("dispatcher", { band: "YELLOW", reason: "It was a toy knife" }, seen)).body.error.code).toBe("SCORE_CHANGED");
    expect((await score(id)).override).toBeNull();
    expect((await set("dispatcher", { band: "YELLOW", reason: "It was a toy knife" })).status).toBe(200);
    expect((await send("dispatcher", "GET", "/incidents")).body.incidents[0].data.risk).toMatchObject({ band: "YELLOW", calculated: "ORANGE" });
    expect(await score(id)).toMatchObject({ inUse: "YELLOW", band: "ORANGE", override: { band: "YELLOW", reason: "It was a toy knife", role: "dispatcher", lapsed: false } });
    await send("call_taker", "POST", `/incidents/${id}/facts`, { name: "serious_injury", action: "confirm" });
    expect(await score(id)).toMatchObject({ inUse: "RED", band: "RED", override: { band: "YELLOW", lapsed: true } });
    expect((await send("dispatcher", "GET", "/incidents")).body.incidents[0].data.risk.band).toBe("RED");
    // it has ended for good, on the record, also when the injury turns out to be wrong
    await send("call_taker", "POST", `/incidents/${id}/facts`, { name: "serious_injury", action: "remove" });
    expect(await score(id)).toMatchObject({ inUse: "ORANGE", band: "ORANGE", override: { lapsed: true } });
    const ended = (await send("dispatcher", "POST", `/incidents/${id}/view`, {})).body.data.timeline.filter((x: { body: { ended?: boolean } }) => x.body.ended);
    expect(ended.map((x: { body: object }) => x.body)).toEqual([{ before: "YELLOW", after: "RED", ended: true }]);
    await set("supervisor", { band: null, reason: "Use the calculated one" }, orange);
    expect((await score(id)).override).toBeNull();
    const log = await pool.query("SELECT detail FROM raise112.audit_event WHERE entity_id = $1 AND action = 'COLOUR_SET' AND outcome = 'ALLOWED' ORDER BY position", [id]);
    expect(log.rows[0].detail).toEqual({ before: "ORANGE", after: "YELLOW", calculated: "ORANGE", score: 51 }); // the reason may name someone, so it stays out
  });

  it("while danger to life is reported nobody sets a colour below Red; once the fact is corrected they can", async () => {
    const id = await call("He is hitting my brother with an iron rod right now.");
    const now = async () => { const s = await score(id); return { band: s.band, inUse: s.inUse, safety: s.safety }; };
    const set = async (role: string, band: string | null) => send(role, "POST", `/incidents/${id}/colour`, { band, reason: "Brother is safe now", seen: await now() });
    expect(await score(id)).toMatchObject({ band: "RED", floor: { id: "LIFE_DANGER" } });
    for (const role of ["dispatcher", "supervisor"]) for (const band of ["GREEN", "YELLOW", "ORANGE"]) {
      const r = await set(role, band);
      expect([r.status, r.body.error.code]).toEqual([409, "LIFE_DANGER"]);
    }
    expect(await score(id)).toMatchObject({ inUse: "RED", override: null });
    // Red may be confirmed and taken back; neither opens a way down
    expect((await set("supervisor", "RED")).status).toBe(200);
    expect((await set("dispatcher", "ORANGE")).body.error.code).toBe("LIFE_DANGER");
    expect((await set("supervisor", null)).status).toBe(200);
    expect((await score(id)).inUse).toBe("RED");
    for (const name of (await score(id)).floor!.facts) await send("call_taker", "POST", `/incidents/${id}/facts`, { name, action: "remove" });
    expect((await score(id)).floor?.id).not.toBe("LIFE_DANGER");
    expect((await set("dispatcher", (await score(id)).band === "GREEN" ? "YELLOW" : "GREEN")).status).toBe(200);
  });

  it("only dispatcher and supervisor may set a colour, and the list follows it", async () => {
    const calm = await call("There is a parked car I do not know.");
    const id = await call(SNATCH, { receivedAt: EARLIER });
    const body = { band: "GREEN", reason: "It was a toy knife", seen: { band: "ORANGE", inUse: "ORANGE", safety: ["weapon_seen"] } };
    await pool.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) VALUES ($1, 'user-investigating_officer', 'investigating_officer', 'x')", [id]);
    for (const role of ["command_centre", "investigating_officer", "call_taker"]) expect((await send(role, "POST", `/incidents/${id}/colour`, body)).status).toBe(403);
    const order = async () => (await send("dispatcher", "GET", "/incidents")).body.incidents.map((i: { incidentId: string }) => i.incidentId);
    expect(await order()).toEqual([id, calm]);
    await send("dispatcher", "POST", `/incidents/${id}/colour`, body);
    expect(await order()).toEqual([calm, id]);
    await send("call_taker", "POST", `/incidents/${id}/facts`, { name: "vehicle_colour", action: "confirm", value: "red" });
    expect(await order()).toEqual([calm, id]); // a new score keeps the officer's colour
    await send("dispatcher", "POST", `/incidents/${id}/colour`, { ...body, band: "RED", seen: { ...body.seen, inUse: "GREEN" } });
    expect(await order()).toEqual([id, calm]);
    await pool.query("UPDATE raise112.incident SET received_at = now() - interval '25 hours' WHERE incident_id = $1", [id]);
    expect(await order()).toEqual([calm, id]); // after a day only the date counts
  });

  it("incidents from before the score existed get one, whatever their age, without asking the sources", async () => {
    const id = await call(ATTACK, { receivedAt: new Date(NOON - 40 * DAY).toISOString() });
    await pool.query("DELETE FROM raise112.incident_score; UPDATE raise112.incident SET risk_rule_version = NULL, risk_rank = 0, ask_at = NULL, asking = false");
    expect(await rescoreOutdated(pool)).toBe(1);
    expect(await score(id)).toMatchObject({ band: "RED", asking: false });
    expect(await askPending(pool, cfgs)).toBe(0);
  });

  it("only an administrator changes the rules: versioned, audited, and open incidents follow (AC-RISK-6)", async () => {
    const id = await call("Someone robbed me of my phone and ran away.");
    const old = (await score(id)).score;
    const v1 = (await send("administrator", "GET", "/score-rules")).body.versions[0];
    expect(Object.keys(v1.weights)).toEqual([...PARTS]);
    const body = { basedOn: 1, weights: { ...v1.weights, severity: 45, threat: 0 }, bands: { YELLOW: 20, ORANGE: 40, RED: 70 }, reason: "Trial of new weights" };
    for (const role of ["dispatcher", "supervisor"]) expect([(await send(role, "GET", "/score-rules")).status, (await send(role, "POST", "/score-rules", body)).status]).toEqual([403, 403]);
    expect((await send("administrator", "POST", "/score-rules", { ...body, weights: { ...body.weights, mo: 11 } })).body.error.code).toBe("WEIGHTS_NOT_100");
    const both = await Promise.all([1, 2].map(() => send("administrator", "POST", "/score-rules", body)));
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await rescoreOutdated(pool)).toBe(1);
    expect(await rescoreOutdated(pool)).toBe(0);
    const s = await score(id);
    expect([s.ruleVersion, s.score !== old, (await history(id)).at(-1)!.cause]).toEqual([2, true, "RULES"]);
    const log = (await pool.query("SELECT actor_id, detail FROM raise112.audit_event WHERE action = 'SCORE_RULES_SET' AND outcome = 'ALLOWED' ORDER BY position DESC LIMIT 1")).rows[0];
    expect([log.actor_id, log.detail.before.weights.severity, log.detail.after.weights.severity]).toEqual(["user-administrator", 25, 45]);
  });
});
