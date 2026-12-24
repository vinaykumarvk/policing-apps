// RAISE-112 P06: which level each source answer gives, at its limits, and what stays "not known". No database.
import { describe, expect, it } from "vitest";
import type { SourceConfigs } from "@puda/api-integrations";
import { offset } from "../../../raise112-simulator/src/data";
import { DAY } from "../geo/repeats";
import { askForScore, inputsFrom, questions, type Answers, type Asked, type Subject } from "../risk/findings";

const SCENE = { latitude: 17.44, longitude: 78.45 };
const MIN = 60_000;
const NOON = Math.floor(Date.now() / DAY) * DAY - DAY + 6.5 * 3_600_000; // 12:00 in India, yesterday
const NOW = NOON + 5 * MIN;
type Fact = Subject["known"]["facts"][number];
const fact = (name: string, value = "yes", status = "STATED") => ({ name, value, status, quote: null, origin: "RULES" }) as unknown as Fact;
const BIKE = [fact("offender_count", "2"), fact("vehicle_type", "motorcycle")];
const MO = ["two on a motorcycle"];
const subject = (facts: Fact[] = BIKE, x: { accuracyM?: number; receivedAt?: number; by?: string } = {}): Subject => ({
  incidentId: "00000000-0000-4000-8000-000000000001", sourceRef: "me", receivedAt: x.receivedAt ?? NOON,
  place: { text: "x", ...SCENE, ...("accuracyM" in x ? { accuracyM: x.accuracyM } : { accuracyM: 40 }) },
  known: { category: { category: "robbery", origin: x.by ?? "RULES" }, facts } as unknown as Subject["known"],
});
const row = (id: string, metres: number, at: number, extra: object = {}) => ({ id, recordTime: new Date(at).toISOString(), confidence: 1, data: { ...offset(SCENE, metres, Number(id.replace(/\D/g, "")) * 50), ...extra } });
const calls = (n: number, x: { metres?: number; daysAgo?: number; mo?: string[] } = {}) => Array.from({ length: n }, (_, i) => row(`c${i}`, x.metres ?? 600 + 200 * i, NOON - (x.daysAgo ?? 5 + 6.1 * i) * DAY, { category: "robbery", mo: x.mo ?? ["other"] }));
const offender = (id: string, x: object = {}) => row(id, 500, NOON - DAY, { personRef: id, name: "Demo", categories: ["robbery"], mo: MO, custody: "free", ...x });
const unit = (id: string, metres: number, ageMin: number, status = "free") => row(id, metres, NOW - ageMin * MIN, { callSign: id, type: "car", status });
const vehicle = (id: string, linkedToCrime = true) => row(id, 9000, NOON, { registration: "TS09XX4587", type: "motorcycle", colour: "black", linkedToCrime });
type Data = Partial<Record<Asked, object[] | "down">>;
const ALL: Asked[] = ["calls112", "cctns", "techdatum", "offenders", "vehicles", "units"];
const ask = (s: Subject, data: Data): Promise<Answers> => {
  const cfg = (id: Asked) => ({ baseUrl: "http://localhost", key: "k", mode: "simulator" as const, now: () => new Date(NOW), fetchImpl: (async () => (data[id] === "down" ? new Response("", { status: 503 }) : new Response(JSON.stringify({ source: id, records: data[id] ?? [] })))) as unknown as typeof fetch });
  return askForScore(Object.fromEntries(ALL.map((id) => [id, cfg(id)])) as SourceConfigs, s, ALL, NOW);
};
const levels = async (data: Data, s = subject(), now = NOW) => inputsFrom(s, await ask(s, data), now).levels;
const confidence = async (data: Data, s: Subject, now = NOW) => inputsFrom(s, await ask(s, data), now).confidence;

describe("similar crime nearby", () => {
  it.each([[0, "no_similar_90d"], [2, "one_or_two_2km"], [3, "three_to_five_2km"], [5, "three_to_five_2km"], [6, "six_or_more_2km"]])("%i calls", async (n, level) => {
    expect((await levels({ calls112: calls(n) })).location).toBe(level);
  });
  it("takes the larger of calls and FIRs, never the sum", async () => {
    const firs = calls(4).map((c, i) => ({ ...c, id: `f${i}`, data: { ...c.data, firNo: `${i}`, precision: "exact", stationPath: "ts.a" } }));
    expect((await levels({ calls112: calls(4), cctns: firs })).location).toBe("three_to_five_2km");
  });
  it("only 90 days and 2 km", async () => {
    expect((await levels({ calls112: calls(1, { daysAgo: 89 }) })).location).toBe("one_or_two_2km");
    for (const x of [{ daysAgo: 91 }, { metres: 2100 }]) expect((await levels({ calls112: calls(1, x) })).location).toBe("no_similar_90d");
  });
  it("many callers about one crime are one crime, and callers about this crime are none", async () => {
    const crowd = (at: number, metres: number) => Array.from({ length: 6 }, (_, i) => row(`c${i}`, metres, at + i * MIN, { category: "robbery", mo: MO }));
    const once = await levels({ calls112: crowd(NOON - 5 * DAY, 100) });
    expect([once.location, once.mo]).toEqual(["one_or_two_2km", "one_match"]);
    expect((await levels({ calls112: crowd(NOON - 6 * MIN, 100) })).location).toBe("no_similar_90d");
    expect((await levels({ calls112: crowd(NOON - 6 * MIN, 900).slice(0, 1) })).location).toBe("one_or_two_2km");
  });
  it("none found is not known while a source is down or sent records nobody could read", async () => {
    expect((await levels({ cctns: "down" })).location).toBeNull();
    expect((await levels({ calls112: [{ id: "bad" }, row("c1", 500, NOON - DAY, { category: "stalking", mo: [] })] })).location).toBeNull();
    expect((await levels({ calls112: [row("c1", 500, NOON - DAY, { category: "something new", mo: [] })] })).location).toBeNull();
  });
});

describe("method, offenders and vehicle", () => {
  const pattern = (x: object = {}, metres = 500, daysAgo = 5) => [row("t1", metres, NOON - daysAgo * DAY, { category: "robbery", mo: MO, cases: 4, ...x })];
  it("a crime pattern counts only for this crime, method, distance and the last 90 days", async () => {
    const answers = await ask(subject(), { techdatum: pattern() });
    expect(answers.techdatum!.status).toBe("ok");
    expect((await levels({ techdatum: pattern() })).mo).toBe("repeat_pattern");
    for (const p of [pattern({ category: "stalking" }), pattern({ mo: ["other"] }), pattern({}, 3200), pattern({}, 500, 95)]) expect((await levels({ techdatum: p })).mo).toBe("none");
    expect((await levels({}, subject([]))).mo).toBeNull(); // the call shows no method
  });
  it("release counts for 30 days", async () => {
    const day = (n: number) => new Date(NOON - n * DAY).toISOString().slice(0, 10);
    expect((await levels({ offenders: [offender("o1", { releasedOn: day(28) })] })).offender).toBe("relevant_recent_release");
    expect((await levels({ offenders: [offender("o1", { releasedOn: day(32) })] })).offender).toBe("relevant_nearby");
  });
  it("reads other words for a motorcycle, in the call and in the record", async () => {
    expect((await levels({ offenders: [offender("o1", { mo: [], vehicleTypes: ["Two Wheeler"] })] }, subject([fact("vehicle_type", "Bike")]))).offender).toBe("relevant_nearby");
  });
  it("a shared vehicle type is enough, no trait at all is not known", async () => {
    const o = { offenders: [offender("o1", { mo: ["other"], vehicleTypes: ["car"] })] };
    expect((await levels(o, subject([fact("vehicle_type", "car")]))).offender).toBe("relevant_nearby");
    expect((await levels(o)).offender).toBe("none");
    expect((await levels(o, subject([]))).offender).toBeNull();
  });
  it("more than 20 vehicles say nothing about one", async () => {
    const s = subject([...BIKE, fact("vehicle_number", "4587")]);
    const n = (k: number) => ({ vehicles: Array.from({ length: k }, (_, i) => vehicle(`v${i}`)) });
    expect([(await levels(n(20), s)).vehicle, (await levels(n(21), s)).vehicle]).toEqual(["linked_to_crime", "described"]);
  });
  it("keeps what a source said when the call taker adds a fact, or the vehicle's colour", async () => {
    const before = subject([...BIKE, fact("vehicle_number", "4587")]);
    const answers = await ask(before, { calls112: calls(6), vehicles: [vehicle("v1")] });
    const after = subject([...BIKE, fact("vehicle_number", "4587"), fact("vehicle_colour", "black"), fact("offender_description", "helmet")]);
    expect(inputsFrom(after, answers, NOW).levels).toMatchObject({ location: "six_or_more_2km", vehicle: "linked_to_crime" });
    const exact = subject(after.known.facts, { accuracyM: 30 });
    expect(inputsFrom(exact, answers, NOW).levels.location).toBe("six_or_more_2km"); // a better place loses nothing
    expect(questions(after).calls112).toBe(questions(before).calls112);
    expect(inputsFrom(subject([...BIKE, fact("vehicle_number", "1111")]), answers, NOW).levels.vehicle).toBe("described");
  });
});

describe("a vague place", () => {
  it.each([[undefined], [15_000]])("accuracy %s: nothing about the surroundings is claimed", async (accuracyM) => {
    const l = await levels({ calls112: calls(6, { mo: MO }), offenders: [offender("o1")], units: [unit("u1", 100, 1)] }, subject(BIKE, { accuracyM }));
    expect([l.location, l.mo, l.offender, l.response]).toEqual([null, null, null, null]);
  });
});

describe("police nearby", () => {
  it.each([
    ["900 m", [unit("u1", 900, 1)], "unit_within_1km"], ["2.5 km", [unit("u1", 2500, 1)], "unit_within_3km"], ["4 km", [unit("u1", 4000, 1)], "no_unit_within_3km"],
    ["busy", [unit("u1", 900, 1, "busy")], "no_unit_within_3km"], ["position 6 minutes old", [unit("u1", 900, 6)], null], ["far, and one of unknown place", [unit("u1", 4000, 1), unit("u2", 100, 9)], null],
  ])("%s", async (_n, units, level) => {
    expect((await levels({ units: units as object[] })).response).toBe(level);
  });
  it("a place known to 1.5 km cannot say within 1 km", async () => {
    expect((await levels({ units: [unit("u1", 900, 1)] }, subject(BIKE, { accuracyM: 1500 }))).response).toBe("unit_within_3km");
  });
  it("is not known any more after ten minutes", async () => {
    expect((await levels({ units: [unit("u1", 900, 1)] }, subject(), NOW + 9 * MIN)).response).toBe("unit_within_1km");
    expect((await levels({ units: [unit("u1", 900, 1)] }, subject(), NOW + 11 * MIN)).response).toBeNull();
  });
});

describe("time, victim and threat", () => {
  const at = (hour: number, minute = 0) => subject(BIKE, { receivedAt: NOON - DAY + ((hour - 12) * 60 + minute) * MIN });
  it.each([[21, 59, "ordinary"], [22, 0, "night_or_isolated"], [4, 59, "night_or_isolated"], [5, 0, "ordinary"]])("%i:%i", async (h, m, level) => {
    expect((await levels({}, at(h, m))).time).toBe(level);
  });
  it("matches the hours at which similar crimes repeat; not known before the sources answer", async () => {
    const eight = Array.from({ length: 8 }, (_, i) => row(`c${i}`, 700 + 150 * i, NOON - (3 + 7 * i) * DAY + (i % 2) * 40 * MIN, { category: "robbery", mo: ["x"] }));
    expect((await levels({ calls112: eight })).time).toBe("matches_past_pattern");
    for (const hours of [-6, 5]) expect((await levels({ calls112: eight }, subject(BIKE, { receivedAt: NOON - DAY + hours * 60 * MIN }))).time).toBe("ordinary");
    expect(inputsFrom(subject(), {}, NOW).levels.time).toBeNull();
  });
  it.each([
    [["victim_alone"], "lone_adult", "victim"], [["victim_alone", "victim_vulnerable"], "vulnerable", "victim"], [[], null, "victim"],
    [["weapon_used"], "weapon_seen", "threat"], [["being_followed_now"], "offender_nearby", "threat"], [["offender_fled_recently"], "offender_fled_recently", "threat"], [["weapon_seen", "attack_in_progress"], "attack_in_progress", "threat"], [["serious_injury"], null, "threat"],
  ] as [string[], string | null, "victim" | "threat"][])("%s gives %s", (names, level, part) => {
    expect(inputsFrom(subject(names.map((n) => fact(n))), {}, NOW).levels[part]).toBe(level);
  });
});

describe("confidence", () => {
  it("counts what the call taker checked of category, threat and victim; what nobody knows counts nothing", async () => {
    const c = async (facts: Fact[], by?: string) => (await confidence({}, subject(facts, { by }))).call_facts_confirmed;
    expect(await c([])).toBe(0);
    expect(await c([], "CALL_TAKER")).toBeCloseTo(1 / 3);
    expect(await c([fact("weapon_seen")], "CALL_TAKER")).toBeCloseTo(1 / 3); // hearing more never lowers it
    expect(await c([fact("weapon_seen", "yes", "CONFIRMED"), fact("victim_alone", "yes", "REMOVED")], "CALL_TAKER")).toBe(1);
  });
  it.each([[undefined, 0.25], [1001, 0.25], [1000, 0.5], [200, 0.75], [50, 1]])("place to %s m", async (accuracyM, part) => {
    expect((await confidence({}, subject(BIKE, { accuracyM }))).location_precision).toBe(part);
  });
  it("sources: how many answered, and how long ago", async () => {
    expect((await confidence({ cctns: "down" }, subject())).sources_answered).toBe(0.8);
    for (const [minutes, part] of [[4, 1], [6, 0.5], [61, 0]]) expect((await confidence({}, subject(), NOW + minutes * MIN)).data_freshness).toBe(part);
  });
});
