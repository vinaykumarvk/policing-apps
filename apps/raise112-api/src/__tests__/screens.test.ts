// RAISE-112 P09: insight cards (FR-CARD), officers on an incident, what the role screens are made of, and live updates.
// Real Postgres and a real network connection for the live messages; the sources answer over the real contract.
import type { AddressInfo } from "node:net";
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import { SOURCE_IDS, type SourceConfigs } from "@puda/api-integrations";
import { offset } from "../../../raise112-simulator/src/data";
import { RAISE_ROLES, type RaiseRole } from "../access";
import { buildRaiseApp } from "../app";
import { saveIncident } from "../incidents";
import { insights, type Card } from "../insights";
import { tokenEnd } from "../live";
import { decide as reallyDecide, takenElsewhere } from "../patrol/advice";
import { questions, type Answers, type Subject } from "../risk/findings";
import { askPending, type ScoreView } from "../risk/store";
import type { WatchView } from "../vehicle/watch";

const AREA = "ts.com_demo.zon_1";
const SCENE = { latitude: 17.44, longitude: 78.45 };
const NOW = Date.parse("2026-12-24T12:00:00Z");
const DAY = 86_400_000;
const facts = { offender_count: "2", vehicle_type: "motorcycle", vehicle_colour: "black", vehicle_number: "4587" };
const subject = (x: { accuracyM?: number; facts?: Record<string, string>; category?: string } = {}): Subject => ({
  incidentId: "i", sourceRef: "r", receivedAt: NOW - 60_000, place: { text: "x", ...SCENE, accuracyM: x.accuracyM ?? 40 },
  known: { category: { category: x.category ?? "chain_snatching", origin: "RULES" }, facts: Object.entries(x.facts ?? facts).map(([name, value]) => ({ name, value, status: "STATED", quote: "x", origin: "RULES" })) },
}) as unknown as Subject;
const method = "two on a motorcycle";
const FOUND = {
  calls112: { similar: 2, byMethod: {}, fitsPattern: false, partial: false, lastAt: NOW - DAY },
  cctns: { similar: 3, byMethod: { [method]: 2 }, fitsPattern: true, partial: false, lastAt: NOW - 60_000 - 4 * DAY - 1000 },
  techdatum: { byMethod: {}, partial: false }, offenders: { relevant: { [method]: 2, motorcycle: 3 }, released: { [method]: 1 }, partial: false },
  vehicles: { linked: true }, units: { nearestM: 1200, stale: false }, cameras: { total: 6, working: 5, partial: false },
};
const answers = (s: Subject, x: Partial<Record<keyof typeof FOUND, object | null>> = {}, ageMs = 5000): Answers => {
  const q = questions(s);
  return Object.fromEntries(Object.entries({ ...FOUND, ...x }).map(([k, finding]) => [k, { question: q[k as keyof typeof q], status: finding ? "ok" : "timeout", askedAt: NOW - ageMs, finding, answeredAt: finding && NOW - ageMs }])) as Answers;
};
const score = (id: string | null) => ({ at: "2026-12-24T11:59:30.000Z", asking: false, floor: id && { id, band: "RED", facts: ["weapon_used"], raised: true } }) as unknown as ScoreView;
const watch = (seenAt: string, x: Partial<WatchView> = {}) => ({ registration: "TS09XX4587", ended: false, sightings: [{ seenAt, latitude: 1, longitude: 1, confidence: 1, from: { distanceM: 1900, direction: "NE" } }], ...x }) as unknown as WatchView;
const JUST = "2026-12-24T11:59:00.000Z";
const cards = (via: RaiseRole[], o: { s?: Subject; a?: Answers; floor?: string | null; watches?: WatchView[]; chosen?: boolean; movedOn?: boolean; taken?: string[] } = {}) => {
  const s = o.s ?? subject();
  return insights(via, s, score(o.floor ?? null), o.a ?? answers(s), o.watches ?? [], o.chosen ? [{ slot: "MAIN", unitId: "U", movedOn: !!o.movedOn } as never, { slot: "MAIN", unitId: "OLD", movedOn: false } as never] : [], new Set(o.taken), NOW);
};
const kinds = (r: ReturnType<typeof cards>) => r!.cards.map((c) => c.kind);
const card = (r: ReturnType<typeof cards>, k: Card["kind"]) => r!.cards.find((c) => c.kind === k);

describe("insight cards", () => {
  it("at most five, the most urgent first, each with its source and time (AC-CARD-1)", () => {
    const all = cards(["investigating_officer"], { floor: "LIFE_DANGER", watches: [watch(JUST)], a: answers(subject(), { units: { nearestM: null, stale: false } }) });
    expect(kinds(all)).toEqual(["DANGER", "SEEN", "NO_UNIT", "VEHICLE", "SIMILAR"]);
    expect(all!.cards.map((c) => c.urgent)).toEqual([true, true, true, false, false]);
    for (const c of all!.cards) expect([c.source, Number.isFinite(Date.parse(c.at))]).toEqual([expect.any(String), true]);
    expect(kinds(cards(["supervisor"]))).toEqual(["VEHICLE", "SIMILAR", "OFFENDERS", "CAMERAS", "UNIT"]);
  });
  it("says only what the sources answered (AC-CARD-2)", () => {
    const r = cards(["supervisor"]);
    // the FIRs know more than the calls and may be the same crimes, so nothing is added up
    expect(card(r, "SIMILAR")).toEqual({ kind: "SIMILAR", urgent: false, source: "cctns", at: new Date(NOW - 5000).toISOString(), open: "nearby", values: { n: 3, least: false, km: 2, days: 90, sameMethod: 2, lastDays: 0, lastFrom: "calls112", fits: true } });
    expect(card(r, "OFFENDERS")!.values).toEqual({ n: 3, km: 3, released: 1 });
    expect(card(r, "CAMERAS")!.values).toEqual({ n: 5, of: 6, least: false, m: 500 });
    expect(card(r, "UNIT")!.values).toEqual({ distanceM: 1200 });
    expect(card(r, "VEHICLE")!.values).toEqual({ last4: "4587" });
    expect(card(cards(["supervisor"], { a: answers(subject(), { calls112: { ...FOUND.calls112, similar: 9, partial: true, lastAt: undefined } }) }), "SIMILAR")).toMatchObject({ source: "calls112", values: { n: 9, least: true, lastDays: 4, lastFrom: "cctns", sameMethod: 0 } });
    expect(card(cards(["supervisor"], { a: answers(subject(), { offenders: { relevant: { [method]: 5, motorcycle: 2 }, released: { [method]: 0, motorcycle: 2 }, partial: false } }) }), "OFFENDERS")!.values).toEqual({ n: 5, km: 3, released: 2 }); // both are said as "at least"
  });
  it("what is not known is on no card, and the silent sources are named", () => {
    const none = Object.fromEntries(Object.keys(FOUND).map((k) => [k, null]));
    const r = cards(["supervisor"], { a: answers(subject(), none) })!;
    expect([r.cards, [...r.silent].sort()]).toEqual([[], Object.keys(FOUND).sort()]);
    expect(kinds(cards(["supervisor"], { a: answers(subject(), { units: { nearestM: null, stale: true } }) }))).not.toContain("NO_UNIT"); // some units have an old position
    expect(kinds(cards(["supervisor"], { a: answers(subject(), {}, 11 * 60_000) }))).not.toContain("UNIT"); // units have moved since
    expect(kinds(cards(["supervisor"], { s: subject({ accuracyM: 800 }) }))).not.toContain("CAMERAS"); // nobody knows which cameras are near
    const zero = { calls112: { ...FOUND.calls112, similar: 0 }, cctns: { ...FOUND.cctns, similar: 0 }, offenders: { relevant: {}, released: { [method]: 0 }, partial: false }, vehicles: { linked: false }, cameras: { total: 0, working: 0, partial: false }, units: { nearestM: 1, stale: false } };
    expect(kinds(cards(["supervisor"], { a: answers(subject(), zero) }))).toEqual(["UNIT"]);
  });
  it("what a vague place or an old answer makes unusable is named, and distances from a vague place say so", () => {
    const at = (accuracyM: number) => cards(["supervisor"], { s: subject({ accuracyM }) })!;
    expect([at(40).unweighed, at(40).silent]).toEqual([[], []]);
    expect(kinds(at(5000))).toEqual(["VEHICLE"]);
    expect([...at(5000).unweighed].sort()).toEqual(["calls112", "cameras", "cctns", "offenders", "techdatum", "units"]);
    expect([kinds(at(2500)), [...at(2500).unweighed].sort()]).toEqual([["VEHICLE", "OFFENDERS"], ["calls112", "cameras", "cctns", "units"]]); // offenders are looked for within 3 km
    expect(card(at(400), "UNIT")!.values).toEqual({ distanceM: 1200, accuracyM: 400 });
    for (const k of ["OFFENDERS", "SIMILAR", "CAMERAS"] as const) expect([k, card(at(400), k)!.values.accuracyM, card(at(40), k)!.values.accuracyM]).toEqual([k, 400, undefined]);
    expect(cards(["supervisor"], { a: answers(subject(), {}, 11 * 60_000) })!.silent).toEqual(["units"]);
    const seen = cards(["dispatcher"], { s: { ...subject(), place: { text: "x", ...SCENE } } as Subject, watches: [watch(JUST)] });
    expect(card(seen, "SEEN")!.values.inexact).toBe(true); // nobody said how exact the place is
    const noPlace = { ...subject(), place: undefined } as Subject;
    expect(cards(["supervisor"], { s: noPlace, a: {} })!.unweighed).toContain("units");
  });
  it("a unit chosen for another incident is not the nearest free one", () => {
    const free = [{ id: "A", m: 300 }, { id: "B", m: 2000 }];
    const got = (taken: string[], f = free) => cards(["dispatcher"], { taken, a: answers(subject(), { units: { nearestM: 300, stale: false, free: f } }) })!;
    expect([card(got([]), "UNIT")!.values.distanceM, card(got(["A"]), "UNIT")!.values.distanceM]).toEqual([300, 2000]);
    expect(kinds(got(["A", "B"]))).toContain("NO_UNIT");
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `M${i}`, m: 100 + i }));
    const unsure = got(many.map((x) => x.id), many); // there may be more than were listed
    expect([kinds(unsure).some((k) => k === "UNIT" || k === "NO_UNIT"), unsure.unitsUnsure, unsure.unweighed]).toEqual([false, true, []]);
    const far = [...many.slice(1), { id: "FAR", m: 6700 }]; // everything within 3 km was listed, and all of it is taken
    expect(kinds(got(far.map((x) => x.id), far))).toContain("NO_UNIT");
  });
  it("an answer about another place or vehicle counts no more", () => {
    const old = answers(subject());
    expect(kinds(cards(["supervisor"], { a: old, s: subject({ category: "robbery", facts: { ...facts, vehicle_number: "9999" } }) }))).toEqual(["CAMERAS", "UNIT"]);
  });
  it("a unit once chosen, an ended watch and an old sighting are no urgent news", () => {
    expect(kinds(cards(["dispatcher"], { chosen: true }))).toEqual(["VEHICLE", "SIMILAR", "CAMERAS"]);
    expect(kinds(cards(["dispatcher"], { chosen: true, movedOn: true }))).toContain("UNIT"); // it went elsewhere, and the older choice does not come back
    expect(kinds(cards(["dispatcher"], { watches: [watch(JUST, { ended: true })] }))).not.toContain("SEEN");
    expect(kinds(cards(["dispatcher"], { watches: [watch("2026-12-24T09:00:00.000Z")] })).at(-1)).toBe("SEEN");
    expect(card(cards(["dispatcher"], { watches: [watch("2026-12-24T11:50:00.000Z"), watch(JUST, { registration: "NEW" })] }), "SEEN")).toMatchObject({ at: JUST, values: { registration: "NEW", distanceM: 1900, direction: "NE" } });
  });
  it("offenders only for those who may see leads, and no cards at all for some roles", () => {
    for (const r of RAISE_ROLES) {
      const got = cards([r]);
      expect([r, !!got, !!got && kinds(got).includes("OFFENDERS")]).toEqual([r, ["dispatcher", "investigating_officer", "supervisor", "command_centre"].includes(r), ["investigating_officer", "supervisor"].includes(r)]);
    }
  });
});

let pool: pg.Pool;
let app: FastifyInstance;
let base: string;
let down: Set<string>;
let asked: Record<string, number>;
const at = (m: number) => offset(SCENE, m, 90);
const rec = (id: string, data: object) => ({ id, recordTime: new Date().toISOString(), confidence: 0.9, data });
const RECORDS: Record<string, unknown[]> = {
  cameras: [rec("C1", { ...at(100), name: "Cam 1", working: true }), rec("C2", { ...at(300), name: "Cam 2", working: false }), rec("C3", { ...at(700), name: "Cam 3", working: true })],
  units: [rec("U1", { ...at(900), callSign: "Demo 1", type: "car", status: "free" })],
};
const cfgs: SourceConfigs = Object.fromEntries(SOURCE_IDS.map((id) => [id, {
  baseUrl: "http://localhost", key: "k".repeat(40), mode: "simulator" as const, timeoutMs: 500,
  fetchImpl: (async (_u: string, i: RequestInit) => {
    asked[id] = JSON.parse(String(i.body)).location?.radiusM;
    return down.has(id) ? new Response("", { status: 503 }) : new Response(JSON.stringify({ source: id, records: RECORDS[id] ?? [] }));
  }) as typeof fetch,
}]));
const bearer = (role: string, o: { sub?: string; nodes?: string[]; ttlSeconds?: number; roles?: string[] } = {}) =>
  mintTestAccessToken({ audience: "raise112", sub: o.sub ?? `user-${role}`, username: `name-${o.sub ?? role}`, roles: o.roles ?? [role], tenant: "telangana-police", nodes: o.nodes ?? [AREA] }, new Date(Date.now() - (o.ttlSeconds ? 300 - o.ttlSeconds : 0) * 1000)); // a token lives 300 s
const call = async (method: "GET" | "POST", path: string, body: object | undefined, role: string, o?: Parameters<typeof bearer>[1]) => {
  const r = await app.inject({ method, url: `/api/v1/${path}`, headers: { authorization: `Bearer ${await bearer(role, o)}` }, ...(body ? { payload: body } : {}) });
  return { status: r.statusCode, body: r.json() };
};
const view = async (id: string, role: string, o?: Parameters<typeof bearer>[1]) => call("POST", `incidents/${id}/view`, {}, role, o);
let refs = 0;
const incident = async (areaPath = AREA) => (await saveIncident(pool, { source: "112", sourceRef: `S-${++refs}`, sourceVersion: 1, areaPath, receivedAt: new Date(Date.now() - 60_000).toISOString(), data: { place: { text: "Demo Market", ...SCENE, accuracyM: 40 } } }, async (c, id) => {
  await c.query("INSERT INTO raise112.incident_category (incident_id, source_version, category, origin) VALUES ($1, 1, 'chain_snatching', 'RULES')", [id]);
  await c.query("INSERT INTO raise112.incident_fact (incident_id, name, value, quote, origin) VALUES ($1, 'direction', 'flyover', 'x', 'RULES'), ($1, 'weapon_used', 'yes', 'x', 'RULES')", [id]);
})).incidentId;
const note = (id: string) => call("POST", `incidents/${id}/notes`, { text: "A note" }, "dispatcher");

beforeAll(async () => {
  await ensureTestPlatformKey();
  process.env.RATE_LIMIT_MAX = process.env.RATE_LIMIT_MUTATION_MAX = "100000";
  pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL });
  app = await buildRaiseApp({ pool, sources: cfgs, logger: false, live: true });
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(() => void ([down, asked] = [new Set(), {}]));

describe("cards on an incident", () => {
  it("come from the sources' own answers, with cameras asked in a small circle, and are on record", async () => {
    const id = await incident();
    expect((await view(id, "dispatcher")).body.insights).toMatchObject({ cards: [] }); // no source has been asked yet
    await pool.query("UPDATE raise112.incident SET ask_at = clock_timestamp() WHERE incident_id = $1", [id]);
    while (await askPending(pool, cfgs, 50));
    const v = (await view(id, "dispatcher")).body;
    expect([asked.cameras, asked.units]).toEqual([500, 3000]);
    expect(v.insights.cards.find((c: Card) => c.kind === "CAMERAS").values).toEqual({ n: 1, of: 2, least: false, m: 500 });
    expect(v.insights.cards[0]).toMatchObject({ kind: "DANGER", urgent: true, values: { facts: ["weapon_used"] } });
    expect(v.data.score.sources.map((s: { source: string }) => s.source)).not.toContain("cameras"); // the score does not rest on them
    const [a] = (await pool.query("SELECT detail FROM raise112.audit_event WHERE entity_id = $1 AND action = 'INCIDENT_VIEW' ORDER BY position DESC LIMIT 1", [id])).rows;
    expect(a.detail.cards).toEqual(v.insights.cards.map((c: Card) => c.kind));
    for (const r of ["call_taker"]) expect((await view(id, r)).body).not.toHaveProperty("insights");
  });
  it("silent cameras are named and change neither score nor confidence", async () => {
    const [one, two] = [await incident(), await incident()];
    const ask = async (id: string) => { await pool.query("UPDATE raise112.incident SET ask_at = clock_timestamp() WHERE incident_id = $1", [id]); await askPending(pool, cfgs, 1); return (await view(id, "supervisor")).body; };
    await pool.query("UPDATE raise112.incident SET ask_at = NULL");
    const good = await ask(one);
    down.add("cameras");
    const bad = await ask(two);
    expect(bad.insights.silent).toEqual(["cameras"]);
    expect([bad.data.score.score, bad.data.score.confidence]).toEqual([good.data.score.score, good.data.score.confidence]);
  });
});

describe("officers on an incident", () => {
  const visit = (role: string, o?: Parameters<typeof bearer>[1]) => call("GET", "auth/me", undefined, role, o);
  const assign = (id: string, userId: string, role: string, by = "supervisor", on = true) => call("POST", `incidents/${id}/assignments`, { userId, role, on }, by);
  it("a responder sees an incident only from their assignment to their removal; both are on the timeline and on record", async () => {
    const id = await incident();
    await visit("first_responder", { sub: "resp-1" });
    const mine = () => view(id, "first_responder", { sub: "resp-1" });
    expect((await mine()).status).toBe(404);
    expect((await assign(id, "resp-1", "first_responder", "dispatcher")).status).toBe(200);
    expect((await assign(id, "resp-1", "first_responder", "dispatcher")).body.error.code).toBe("ASSIGNED");
    expect((await mine()).status).toBe(200);
    const taker = (await view(id, "call_taker")).body; // the names of colleagues are not part of their screen
    expect([taker.team, taker.data.timeline.some((x: { kind: string }) => x.kind === "ASSIGN")]).toEqual([undefined, false]);
    const v = (await view(id, "supervisor")).body;
    expect(v.team).toEqual([{ userId: "resp-1", username: "name-resp-1", role: "first_responder", at: expect.any(String) }]);
    expect(v.data.timeline[0]).toMatchObject({ kind: "ASSIGN", role: "dispatcher", body: { action: "ADD", role: "first_responder", officer: "name-resp-1" } });
    expect((await assign(id, "resp-1", "first_responder", "dispatcher", false)).status).toBe(200);
    expect((await assign(id, "resp-1", "first_responder", "dispatcher", false)).body.error.code).toBe("NOT_ASSIGNED");
    expect((await mine()).status).toBe(404);
    const seen = (await pool.query("SELECT action FROM raise112.audit_event WHERE entity_id = $1 AND action LIKE 'OFFICER_%' ORDER BY position", [id])).rows.map((x) => x.action);
    expect(seen).toEqual(["OFFICER_ASSIGNED", "OFFICER_REMOVED"]);
  });
  it("only officers who hold the role, are posted there and came lately can be chosen", async () => {
    const id = await incident();
    await visit("first_responder", { sub: "here", nodes: ["ts.com_demo"] });
    await visit("first_responder", { sub: "elsewhere", nodes: ["ts.com_demo.zon_2"] });
    await visit("first_responder", { sub: "lookalike", nodes: ["ts.com_demo.zon"] });
    await visit("first_responder", { sub: "long-ago" });
    await visit("call_taker", { sub: "taker" });
    await visit("investigating_officer", { sub: "io" });
    await pool.query("UPDATE raise112.officer SET seen_at = now() - interval '31 days' WHERE user_id = 'long-ago'");
    const list = async (by: string) => (await call("POST", `incidents/${id}/officers`, {}, by)).body.officers.map((o: { userId: string }) => o.userId).filter((u: string) => !u.startsWith("user-") && u !== "resp-1").sort();
    expect(await list("dispatcher")).toEqual(["here"]);
    expect(await list("supervisor")).toEqual(["here", "io"]);
    for (const u of ["elsewhere", "lookalike", "long-ago", "taker", "nobody"]) expect([u, (await assign(id, u, "first_responder")).body.error?.code]).toEqual([u, "OFFICER_UNKNOWN"]);
    expect((await visit("first_responder", { sub: "here", roles: ["call_taker"] })).status).toBe(200); // the role was taken away
    expect((await assign(id, "here", "first_responder")).body.error.code).toBe("OFFICER_UNKNOWN");
  });
  it("who may assign whom", async () => {
    const id = await incident();
    expect((await assign(id, "a\u0000b", "first_responder")).status).toBe(400);
    await visit("investigating_officer", { sub: "io" });
    for (const r of RAISE_ROLES) {
      const io = (await assign(id, "io", "investigating_officer", r)).status;
      const list = (await call("POST", `incidents/${id}/officers`, {}, r)).status;
      const area = ["call_taker", "dispatcher", "supervisor", "command_centre"].includes(r);
      expect([r, io, list]).toEqual([r, r === "supervisor" ? 200 : area ? 403 : 404, r === "supervisor" || r === "dispatcher" ? 200 : area ? 403 : 404]);
    }
    expect((await view(id, "dispatcher")).body.can.assign).toEqual(["first_responder"]);
    expect((await view(id, "supervisor")).body.can.assign).toEqual(["first_responder", "investigating_officer"]);
    expect((await view(id, "command_centre")).body.can.assign).toEqual([]);
  });
});

describe("what the role screens are made of", () => {
  const decide = async (id: string, slot: string, unit: string, about?: string) => {
    const advice = { about: about ?? (await view(id, "dispatcher")).body.about.patrol, units: [{ id: "U1", callSign: "Demo 1" }, { id: "U2", callSign: "Demo 2" }, { id: "UX1", callSign: "Demo X1" }, { id: "UX2", callSign: "Demo X2" }], intercept: { at: { roads: ["A Road", "B Road"], soonest: "2026-12-24T10:00:00.000Z" } } };
    const { advice_id } = (await pool.query("INSERT INTO raise112.patrol_advice (incident_id, user_id, advice) VALUES ($1, 'u', $2) RETURNING advice_id", [id, JSON.stringify(advice)])).rows[0];
    await pool.query("INSERT INTO raise112.patrol_decision (advice_id, slot, action, chosen_unit, user_id) VALUES ($1, $2, 'ACCEPT', $3, 'u')", [advice_id, slot, unit]);
  };
  it("a responder gets the direction and where a unit is to wait, but no history, cards, team or units", async () => {
    const id = await incident();
    await pool.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) VALUES ($1, 'user-first_responder', 'first_responder', 't')", [id]);
    const mine = async () => (await view(id, "first_responder")).body;
    expect((await mine()).data).not.toHaveProperty("meet");
    await decide(id, "INTERCEPT", "U2");
    const v = await mine();
    expect(v.data).toMatchObject({ direction: "flyover", meet: { callSign: "Demo 2", roads: ["A Road", "B Road"], soonest: "2026-12-24T10:00:00.000Z", changed: false } });
    for (const k of ["insights", "team", "decisions", "watches"]) expect(v).not.toHaveProperty(k);
    for (const k of ["timeline", "score", "transcript", "facts"]) expect(v.data).not.toHaveProperty(k);
    expect([v.via, v.can.assign]).toEqual([["first_responder"], []]);
    await decide(id, "INTERCEPT", "U1", "another call");
    expect((await mine()).data.meet).toMatchObject({ callSign: "Demo 1", changed: true });
    expect((await view(id, "dispatcher")).body.data).not.toHaveProperty("meet");
  });
  it("a unit chosen for another incident later is no longer coming here, and the officers here are told", async () => {
    const [a, b] = [await incident(), await incident()];
    await pool.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) VALUES ($1, 'user-first_responder', 'first_responder', 't')", [a]);
    await decide(a, "MAIN", "UX1");
    await decide(a, "INTERCEPT", "UX2");
    const row = async () => (await call("GET", "incidents?limit=100", undefined, "supervisor")).body.incidents.find((i: { incidentId: string }) => i.incidentId === a);
    const meet = async () => (await view(a, "first_responder")).body.data.meet;
    expect([(await row()).unit?.callSign, (await meet())?.callSign]).toEqual(["Demo X1", "Demo X2"]);
    const { about } = (await view(b, "dispatcher")).body;
    const unit = (n: number) => ({ id: `UX${n}`, callSign: `Demo X${n}`, status: "busy" });
    const make = async (id: string, n: number, about: string) => (await pool.query("INSERT INTO raise112.patrol_advice (incident_id, user_id, advice) VALUES ($1, 'u', $2) RETURNING advice_id", [id, JSON.stringify({ about, main: unit(n), units: [unit(n)] })])).rows[0].advice_id;
    const before = (await row()).changedAt;
    const who = { userId: "d", roles: ["dispatcher" as const], scope: [AREA] };
    expect(await reallyDecide(pool, who, b, await make(b, 1, about.patrol), about.patrol, { slot: "MAIN", action: "ACCEPT" })).toBe("OK");
    const now = await row();
    expect([now.unit, now.changedAt > before]).toEqual([null, true]);
    expect(await meet()).toBeDefined(); // another unit
    const v = (await view(a, "dispatcher")).body;
    expect(v.decisions.map((d: { unitId: string; movedOn: boolean }) => [d.unitId, d.movedOn])).toEqual([["UX2", false], ["UX1", true]]);
    expect(v.data.timeline[0]).toMatchObject({ kind: "PATROL", body: { slot: "MAIN", action: "MOVED", unit: "Demo X1" } });
    expect(JSON.stringify(v)).not.toContain(b);
    const odd = await call("POST", `incidents/${b}/patrol/decisions`, { adviceId: await make(b, 1, about.patrol), slot: "MAIN", action: "CHANGE", unitId: "a\u0000b" }, "dispatcher");
    expect([odd.status, odd.body.error.code]).toEqual([400, "VALUE_INVALID"]);
    // told once, and back again
    expect(await reallyDecide(pool, who, b, await make(b, 2, about.patrol), about.patrol, { slot: "BACKUP", action: "ACCEPT" })).toBe("NOTHING_TO_ACCEPT");
    await decide(b, "BACKUP", "UX2");
    expect(await meet()).toBeUndefined();
    await decide(b, "BACKUP", "UX3"); // the other incident lets it go again, so it is free for a third
    const third = await takenElsewhere(pool, await incident());
    expect([third.taken.has("UX1"), third.taken.has("UX2"), third.taken.has("UX3")]).toEqual([true, false, true]);
    const moves = async (id: string) => (await view(id, "dispatcher")).body.data.timeline.filter((x: { body: { action?: string } }) => x.body.action === "MOVED").length;
    expect([await moves(a), await moves(b)]).toEqual([1, 0]);
  });
  it("two decisions that each take the other's unit do not wait for each other for ever", async () => {
    const who = { userId: "d", roles: ["dispatcher" as const], scope: [AREA] };
    for (let n = 0; n < 6; n++) {
      const [a, b] = [await incident(), await incident()];
      const { patrol } = (await view(a, "dispatcher")).body.about;
      const make = async (id: string, u: string, status: string) => (await pool.query("INSERT INTO raise112.patrol_advice (incident_id, user_id, advice) VALUES ($1, 'u', $2) RETURNING advice_id", [id, JSON.stringify({ about: patrol, main: { id: u, callSign: u, status }, units: [] })])).rows[0].advice_id;
      const take = (id: string, adviceId: string) => reallyDecide(pool, who, id, adviceId, patrol, { slot: "MAIN", action: "ACCEPT" });
      expect([await take(a, await make(a, `P${n}`, "free")), await take(b, await make(b, `Q${n}`, "free"))]).toEqual(["OK", "OK"]);
      const [x, y] = [await make(a, `Q${n}`, "busy"), await make(b, `P${n}`, "busy")];
      expect(await Promise.all([take(a, x), take(b, y)])).toEqual(["OK", "OK"]);
    }
  });
  it("lists say whether a unit has been chosen, to those who may see units", async () => {
    const id = await incident();
    const row = async (role: string) => (await call("GET", "incidents?limit=100", undefined, role)).body.incidents.find((i: { incidentId: string }) => i.incidentId === id);
    expect((await row("supervisor")).unit).toBeNull();
    await decide(id, "BACKUP", "U1");
    expect((await row("supervisor")).unit).toBeNull();
    await decide(id, "MAIN", "U1");
    await decide(id, "MAIN", "U2");
    expect((await row("supervisor")).unit).toEqual({ callSign: "Demo 2", at: expect.any(String) });
    expect(await row("call_taker")).not.toHaveProperty("unit");
  });
});

describe("live updates", () => {
  /** Reads a stream as it comes. */
  const listen = async (role: string, o?: Parameters<typeof bearer>[1]) => {
    const stop = new AbortController();
    const r = await fetch(`${base}/api/v1/live`, { headers: { authorization: `Bearer ${await bearer(role, o)}` }, signal: stop.signal });
    let [text, ended] = ["", false];
    if (r.ok) void (async () => { for await (const x of r.body as unknown as AsyncIterable<Uint8Array>) text += Buffer.from(x).toString(); })().catch(() => undefined).then(() => (ended = true));
    const until = async (f: () => boolean, ms = 3000) => { const from = Date.now(); while (!f() && Date.now() - from < ms) await new Promise((x) => setTimeout(x, 20)); return f(); };
    const told = () => [...text.matchAll(/^data: (.+)$/gm)].flatMap((m) => JSON.parse(m[1]).incidents ?? []) as string[];
    if (r.ok) await until(() => text.includes("event: open"));
    return { status: r.status, headers: r.headers, told, ended: () => ended, until, text: () => text, stop: () => stop.abort() };
  };
  const quiet = () => new Promise((r) => setTimeout(r, 600));

  it("a change reaches an open screen within a second, with ids and nothing else, and nobody whose work it is not", async () => {
    const [id, other] = [await incident(), await incident("ts.com_demo.zon_2")];
    await quiet();
    const [a, b, c] = [await listen("dispatcher"), await listen("supervisor", { nodes: ["ts.com_demo.zon_2"] }), await listen("first_responder")];
    expect([a.headers.get("content-type"), a.headers.get("x-accel-buffering"), a.headers.get("cache-control")]).toEqual(["text/event-stream; charset=utf-8", "no", "no-store, no-transform"]);
    const from = Date.now();
    await note(id);
    expect(await a.until(() => a.told().includes(id))).toBe(true);
    expect(Date.now() - from).toBeLessThan(1000);
    await call("POST", `incidents/${other}/notes`, { text: "B note" }, "supervisor", { nodes: ["ts.com_demo.zon_2"] });
    await b.until(() => b.told().length > 0);
    await quiet();
    expect([new Set(a.told()), new Set(b.told()), c.told()]).toEqual([new Set([id]), new Set([other]), []]);
    expect(a.text()).not.toMatch(/note|Demo|zon/);
    [a, b, c].forEach((x) => x.stop());
  });
  it("tells an officer about a new incident, and once more when one leaves their work", async () => {
    const s = await listen("first_responder", { sub: "resp-9" });
    await call("GET", "auth/me", undefined, "first_responder", { sub: "resp-9" });
    const id = await incident();
    await quiet();
    expect(s.told()).toEqual([]);
    await call("POST", `incidents/${id}/assignments`, { userId: "resp-9", role: "first_responder", on: true }, "supervisor");
    expect(await s.until(() => s.told().length === 1)).toBe(true);
    await call("POST", `incidents/${id}/assignments`, { userId: "resp-9", role: "first_responder", on: false }, "supervisor");
    expect(await s.until(() => s.told().length === 2)).toBe(true);
    await note(id);
    await quiet();
    expect(s.told()).toEqual([id, id]);
    s.stop();
  });
  it("work that changes nothing on the screen sends nothing", async () => {
    const id = await incident();
    await quiet();
    const s = await listen("dispatcher");
    await pool.query("UPDATE raise112.incident SET ask_at = NULL, ask_attempts = 3 WHERE incident_id = $1", [id]);
    await quiet();
    expect(s.told()).toEqual([]);
    s.stop();
  });
  it("ends with the token, refuses without one, without a role and beyond ten for one officer", async () => {
    const s = await listen("dispatcher", { ttlSeconds: 2 });
    expect(s.status).toBe(200);
    expect(await s.until(s.ended, 4000)).toBe(true);
    expect((await fetch(`${base}/api/v1/live`)).status).toBe(401);
    expect([(await listen("administrator")).status, (await listen("nobody")).status]).toEqual([403, 403]);
    const many = await Promise.all(Array.from({ length: 10 }, () => listen("dispatcher", { sub: "busy" })));
    expect(many.map((x) => x.status)).toEqual(Array(10).fill(200));
    expect((await listen("dispatcher", { sub: "busy" })).status).toBe(503);
    many[0].stop();
    await quiet();
    const again = await listen("dispatcher", { sub: "busy" });
    expect(again.status).toBe(200);
    [again, ...many].forEach((x) => x.stop());
  });
  it("when the database's signal is lost every stream ends, and it comes back by itself", async () => {
    const id = await incident();
    const s = await listen("dispatcher");
    await pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND (query LIKE 'LISTEN%' OR query = 'SELECT 1')");
    expect(await s.until(s.ended)).toBe(true);
    let t = await listen("dispatcher");
    for (const from = Date.now(); t.status !== 200 && Date.now() - from < 6000; t = await listen("dispatcher")) await new Promise((r) => setTimeout(r, 200));
    await note(id);
    expect(await t.until(() => t.told().includes(id))).toBe(true);
    t.stop();
  });
  it("when a question to the database hangs, the streams end instead of going silent, and new ones work", async () => {
    const id = await incident();
    await quiet();
    const s = await listen("dispatcher");
    const real = pool.query.bind(pool) as (...a: unknown[]) => unknown;
    const spy = vi.spyOn(pool, "query").mockImplementation(((...a: unknown[]) => (String(a[0]).includes("CROSS JOIN LATERAL") ? new Promise(() => undefined) : real(...a))) as never);
    await pool.query("UPDATE raise112.incident SET changed_at = clock_timestamp() WHERE incident_id = $1", [id]);
    expect(await s.until(s.ended, 7000)).toBe(true);
    spy.mockRestore();
    const t = await listen("dispatcher");
    await note(id);
    expect(await t.until(() => t.told().includes(id))).toBe(true);
    t.stop();
  }, 15_000);
  it("officers who see the same are asked about once; assigned work is asked about for each", async () => {
    const id = await incident();
    await quiet();
    const all = [];
    for (let n = 0; n < 5; n++) all.push(await listen("dispatcher", { sub: `d-${n}` }), await listen("first_responder", { sub: `r-${n}` }));
    const spy = vi.spyOn(pool, "query");
    await note(id);
    for (const s of all.filter((_, i) => i % 2 === 0)) expect(await s.until(() => s.told().includes(id))).toBe(true);
    await quiet();
    // one is the note's own check of the right to the incident
    expect(spy.mock.calls.filter((c) => String(c[0]).includes("CROSS JOIN LATERAL")).length).toBe(1 + 1 + 5);
    spy.mockRestore();
    expect(all.filter((_, i) => i % 2).flatMap((s) => s.told())).toEqual([]);
    all.forEach((s) => s.stop());
  });
  it("a question that comes too late is not asked for streams that have ended", async () => {
    const id = await incident();
    await quiet();
    const all = [];
    for (let n = 0; n < 30; n++) all.push(await listen("first_responder", { sub: `late-${n}` }));
    const real = pool.query.bind(pool) as (...a: unknown[]) => unknown;
    let asked = 0;
    const spy = vi.spyOn(pool, "query").mockImplementation(((...a: unknown[]) => (String(a[0]).includes("CROSS JOIN LATERAL") ? (asked++, new Promise((r) => setTimeout(r, 300)).then(() => real(...a))) : real(...a))) as never);
    await pool.query("UPDATE raise112.incident SET changed_at = clock_timestamp() WHERE incident_id = $1", [id]);
    await new Promise((r) => setTimeout(r, 500));
    all.forEach((s) => s.stop());
    await new Promise((r) => setTimeout(r, 1500));
    spy.mockRestore();
    expect(asked).toBeLessThan(15);
  });
  it("open streams do not keep the server from stopping", async () => {
    const own = await buildRaiseApp({ pool, logger: false, live: true });
    await own.listen({ port: 0, host: "127.0.0.1" });
    const r = await fetch(`http://127.0.0.1:${(own.server.address() as AddressInfo).port}/api/v1/live`, { headers: { authorization: `Bearer ${await bearer("dispatcher")}` } });
    expect(r.status).toBe(200);
    const from = Date.now();
    await Promise.all([own.close(), r.text()]);
    expect(Date.now() - from).toBeLessThan(2000);
  });
  it("reads the end of a token from the header or the cookie", () => {
    const token = `x.${Buffer.from(JSON.stringify({ exp: 100 })).toString("base64url")}.y`;
    expect([tokenEnd({ authorization: `Bearer ${token}` }, "c"), tokenEnd({ cookie: `a=1; c=${token}; d=2` }, "c"), tokenEnd({ cookie: `cc=${token}` }, "c"), tokenEnd({ authorization: "Bearer x" }, "c")]).toEqual([100_000, 100_000, null, null]);
  });
});
