// RAISE-112 P04: feed -> incident -> understanding -> call taker's decisions. Real Postgres and the real simulator over HTTP.
import type { AddressInfo } from "node:net";
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, LlmUnavailableError, mintTestAccessToken } from "@puda/api-core";
import type { SourceConfig } from "@puda/api-integrations";
import { buildSimulator } from "../../../raise112-simulator/src/server";
import { buildRaiseApp } from "../app";
import { loadConfig } from "../config";
import { pollFeed, repeat, takeCall, type IntakeOptions } from "../intake/intake";
import { askAi, createRaiseLlm, forAi, readReply, startReading, understandPending } from "../understanding/ai";
import { latinHindi } from "../understanding/hindi-latin";
import { understand } from "../understanding/rules";
import { FACTS, SAFETY_FACTS } from "../understanding/vocabulary";
import { loadCalls, scoreCalls } from "./calls";

const AREA = "ts.com_demo";
const KEY = "s".repeat(40);
const NO_SAFETY = Object.fromEntries(SAFETY_FACTS.map((f) => [f, 0]));
let pool: pg.Pool;
let app: FastifyInstance;
let sim: FastifyInstance;
let feed: SourceConfig;
let o: IntakeOptions;
let token: string;
const post = (url: string, payload: object, bearer = token) => app.inject({ method: "POST", url, headers: { authorization: `Bearer ${bearer}` }, payload });
const mint = (role: string, nodes = [AREA]) => mintTestAccessToken({ audience: "raise112", sub: `user-${role}`, username: role, roles: [role], tenant: "telangana-police", nodes });
const view = async (id: string, bearer = token) => (await post(`/api/v1/incidents/${id}/view`, {}, bearer)).json();
const simPost = (url: string, payload: object = {}) => sim.inject({ method: "POST", url, headers: { authorization: `Bearer ${KEY}` }, payload });
const count = async (sql: string) => Number((await pool.query(sql)).rows[0].count);
const call = (text: string, extra: object = {}) => ({ seq: 1, ref: "C-1", version: 1, receivedAt: "2026-12-24T10:00:00Z", channel: "voice", language: "en", text, ...extra });

async function startSim(): Promise<void> {
  sim = buildSimulator({ key: KEY });
  await sim.listen({ port: 0, host: "127.0.0.1" });
  feed = { baseUrl: `http://127.0.0.1:${(sim.server.address() as AddressInfo).port}`, key: KEY, mode: "simulator" };
  o = { feed, area: AREA, ai: true };
}
/** The shared gateway with a stand-in for Google: `reply` is the model's JSON, or null for a dead service. */
function gateway(reply: object | null, sent: string[] = []) {
  process.env.GEMINI_API_KEY = "test-key";
  return createRaiseLlm(pool, (async (_u: unknown, i: RequestInit) => {
    sent.push(String(i.body));
    if (!reply) return new Response("{}", { status: 500 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] }));
  }) as typeof fetch);
}

beforeAll(async () => {
  for (const k of ["OPEN_AI_API_KEY", "ANTHROPIC_API_KEY"]) delete process.env[k];
  pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL, max: 8 });
  await ensureTestPlatformKey();
  app = await buildRaiseApp({ pool, logger: false });
  token = await mint("call_taker");
});
afterAll(async () => {
  await sim?.close();
  await app?.close();
  await pool?.end();
});
beforeEach(async () => {
  await sim?.close();
  await startSim();
  await pool.query("DELETE FROM raise112.incident; DELETE FROM raise112.intake_cursor; DELETE FROM raise112.intake_rejected");
});

describe("reading the 112 feed", () => {
  it("a scripted call becomes an incident with category, facts, station and timeline, before any AI (AC-01-1, AC-03-1)", async () => {
    await simPost("/scenarios/chain-snatching");
    const started = Date.now();
    expect(await pollFeed(pool, o)).toEqual({ status: "ok", taken: 1 });
    expect(Date.now() - started).toBeLessThan(3000);
    const id = (await pool.query("SELECT incident_id FROM raise112.incident")).rows[0].incident_id;
    const v = await view(id);
    expect(v).toMatchObject({ areaPath: "ts.com_demo.zon_1.sdv_11.ps_01", aiState: "PENDING", can: { correct: true, note: true } });
    expect(v.data).toMatchObject({ category: "chain_snatching", weapon: "knife", vehicle: "black motorcycle 4587", callerPhone: "+91 00000 00112", place: { text: "Demo Market, gate 2", accuracyM: 40 } });
    expect(v.data.classification.confidence).toBeGreaterThan(50);
    expect(v.data.classification.second.confidence).toBeGreaterThan(0);
    expect(v.data.safetyWarning).toContain("weapon_seen");
    expect(v.data.facts.find((f: { name: string }) => f.name === "weapon_seen").quote).toBe("One of them had a knife.");
    expect(v.data.timeline.map((t: { kind: string }) => t.kind)).toEqual(["SCORE", "CALL"]);
  });

  it("each call once; a new version updates it; two readers at once take nothing twice (AC-01-2)", async () => {
    const c = { ref: "R-1", version: 1, text: "A man is following me." };
    await simPost("/feeds/112", c);
    await simPost("/feeds/112", { ref: "R-2", version: 1, text: "There is a fire." });
    const both = await Promise.all([pollFeed(pool, o), pollFeed(pool, o)]);
    expect(both.reduce((n, r) => n + r.taken, 0)).toBe(2);
    await simPost("/feeds/112", { ...c, version: 2, text: "A man is following me. He has a knife." });
    expect((await pollFeed(pool, o)).taken).toBe(1);
    expect((await pollFeed(pool, o)).taken).toBe(0);
    expect(await count("SELECT count(*) FROM raise112.incident")).toBe(2);
    expect(await count("SELECT count(*) FROM raise112.incident_version")).toBe(3);
  });

  it("a restarted feed is read again from the start without copies", async () => {
    for (const ref of ["A", "B"]) await simPost("/feeds/112", { ref, version: 1, text: "Demo call" });
    await pollFeed(pool, o);
    await sim.close();
    await startSim();
    for (const ref of ["B", "C"]) await simPost("/feeds/112", { ref, version: 1, text: "Demo call" });
    await pollFeed(pool, o);
    expect((await pool.query("SELECT source_ref FROM raise112.incident ORDER BY 1")).rows.map((r) => r.source_ref)).toEqual(["A", "B", "C"]);
  });

  it("RAISE-112 stopped: 112 goes on, and the missed calls arrive afterwards (NFR-1, ACC-E2E-3)", async () => {
    await pollFeed(pool, o);
    for (let i = 0; i < 60; i++) expect((await simPost("/feeds/112", { ref: `M-${i}`, version: 1, text: "Demo call" })).statusCode).toBe(201);
    expect([(await pollFeed(pool, o)).taken, (await pollFeed(pool, o)).taken]).toEqual([50, 10]);
  });

  it("a crash between saving a call and moving on repeats the call and skips none", async () => {
    await simPost("/feeds/112", { ref: "X", version: 1, text: "Demo call" });
    await pool.query("ALTER TABLE raise112.intake_cursor ADD CONSTRAINT tmp CHECK (position < 1)");
    try {
      await expect(pollFeed(pool, o)).rejects.toThrow();
    } finally {
      await pool.query("ALTER TABLE raise112.intake_cursor DROP CONSTRAINT tmp");
    }
    expect((await pollFeed(pool, o)).taken).toBe(1);
    expect(await count("SELECT count(*) FROM raise112.incident")).toBe(1);
    expect(await count("SELECT count(*) FROM raise112.incident_update WHERE kind = 'CALL'")).toBe(1);
  });

  it("a call the database refuses is recorded by reference and holds up nothing (review 1)", async () => {
    for (const ref of ["P-1", "POISON", "P-3"]) await simPost("/feeds/112", { ref, version: 1, text: "Demo call" });
    await pool.query("ALTER TABLE raise112.incident ADD CONSTRAINT tmp CHECK (source_ref <> 'POISON')");
    try {
      expect(await pollFeed(pool, o)).toEqual({ status: "ok", taken: 3 });
    } finally {
      await pool.query("ALTER TABLE raise112.incident DROP CONSTRAINT tmp");
    }
    expect((await pool.query("SELECT source_ref FROM raise112.incident ORDER BY 1")).rows.map((r) => r.source_ref)).toEqual(["P-1", "P-3"]);
    expect((await pool.query("SELECT seq::int, source_ref, reason FROM raise112.intake_rejected")).rows).toEqual([{ seq: 2, source_ref: "POISON", reason: "DATABASE 23514" }]);
  });

  it("a database connection lost in the middle of a read does not end the server, and reading goes on (review 2)", async () => {
    await simPost("/feeds/112", { ref: "L", version: 1, text: "Demo call" });
    const cut: SourceConfig = { ...feed, fetchImpl: async (u, i) => {
      await pool.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND objid = 112001 AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
      await new Promise((r) => setTimeout(r, 50));
      return fetch(u, i);
    } };
    await expect(pollFeed(pool, { ...o, feed: cut })).rejects.toThrow();
    expect(await pollFeed(pool, o)).toEqual({ status: "ok", taken: 1 });
  });

  it("a dead feed is reported, the loop keeps going, and its messages carry no call text", async () => {
    expect(await pollFeed(pool, { ...o, feed: { ...feed, baseUrl: "http://127.0.0.1:9" } })).toEqual({ status: "unavailable", taken: 0 });
    let n = 0;
    const lines: string[] = [];
    const real = [console.log, console.warn, console.error];
    console.log = console.warn = console.error = (...a: unknown[]) => void lines.push(a.join(" "));
    const stop = repeat("t", async () => {
      n++;
      throw new Error("secret words of a caller");
    }, 1, 1);
    await new Promise((r) => setTimeout(r, 50));
    await stop();
    [console.log, console.warn, console.error] = real;
    expect(n).toBeGreaterThan(2);
    expect(lines.join()).not.toContain("secret");
  });

  it("a station outside the area goes to the control room", async () => {
    const id = await takeCall(pool, call("Demo", { stationPath: "ap.vja.ps_01" }), o);
    expect((await pool.query("SELECT area_path FROM raise112.incident WHERE incident_id = $1", [id])).rows[0].area_path).toBe(AREA);
  });

  it("settings are checked at start-up", () => {
    const env = { RAISE112_DATABASE_URL: "x", RAISE112_FEED_BASE_URL: "http://127.0.0.1:1", RAISE112_FEED_KEY: "k", RAISE112_INTAKE_AREA: AREA };
    expect(loadConfig(env).intake).toMatchObject({ area: AREA, feed: { mode: "simulator" } });
    expect(loadConfig({ RAISE112_DATABASE_URL: "x" }).intake).toBeNull();
    for (const bad of [{ RAISE112_INTAKE_AREA: "" }, { RAISE112_FEED_KEY: "" }, { RAISE112_FEED_BASE_URL: "http://example.org" }]) expect(() => loadConfig({ ...env, ...bad })).toThrow(/FATAL/);
  });
});

describe("the AI step", () => {
  const TEXT = "My name is Ramesh Kumar. Two men on a black motorcycle took my chain. One had a knife.";
  const REPLY = { first: { category: "robbery", confidence: 70 }, second: { category: "chain_snatching", confidence: 25 }, safety: { ...NO_SAFETY, weapon_seen: 3 }, facts: [{ name: "direction", value: "flyover", sentence: 2 }] };

  it("sends no name, refines the category and keeps the word rules' reading", async () => {
    const sent: string[] = [];
    const id = await takeCall(pool, call(TEXT), o);
    expect(await understandPending(pool, gateway(REPLY, sent))).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("black motorcycle");
    expect(sent[0]).not.toMatch(/Ramesh|Kumar/);
    const v = await view(id);
    expect(v.aiState).toBe("DONE");
    // the score follows the AI's reading at once
    expect((await pool.query("SELECT cause, inputs->'levels'->>'severity' AS severity FROM raise112.incident_score WHERE incident_id = $1 ORDER BY score_id DESC LIMIT 1", [id])).rows).toEqual([{ cause: "AI", severity: "robbery" }]);
    expect(v.data.classification).toMatchObject({ category: "robbery", origin: "AI", confidence: 70, second: { category: "chain_snatching" } });
    expect(v.data.facts.find((f: { name: string }) => f.name === "direction").quote).toBe("Two men on a black motorcycle took my chain.");
    expect((await pool.query("SELECT origin FROM raise112.incident_category ORDER BY category_id")).rows.map((r) => r.origin)).toEqual(["RULES", "AI"]);
    const log = (await pool.query("SELECT prompt_version, to_jsonb(l)::text AS p FROM raise112.model_prediction_log l ORDER BY prediction_id DESC LIMIT 1")).rows[0];
    expect(log.prompt_version).toBe("CLASSIFICATION@2");
    expect(log.p).not.toMatch(/Ramesh|Kumar|black motorcycle/);
  });

  it("a dead AI leaves the word rules' reading and manual entry working (AC-03-3)", async () => {
    const id = await takeCall(pool, call("Something happened near the tank."), o);
    // the real gateway with a service that refuses, and a time limit that ends its retries
    const real = gateway(null);
    const dead = { ...real, llmRoute: (r: { signal?: AbortSignal }) => real.llmRoute({ ...r, signal: AbortSignal.timeout(50) } as never) } as typeof real;
    expect(await understandPending(pool, dead)).toBe(1);
    const failed = await view(id);
    expect([failed.aiState, failed.data.category]).toEqual(["FAILED", undefined]);
    expect((await post(`/api/v1/incidents/${id}/category`, { category: "robbery" })).statusCode).toBe(200);
    expect((await post(`/api/v1/incidents/${id}/facts`, { name: "weapon_type", action: "confirm", value: "gun" })).statusCode).toBe(200);
    expect((await post(`/api/v1/incidents/${id}/facts`, { name: "weapon_seen", action: "confirm" })).statusCode).toBe(200);
    expect((await view(id)).data).toMatchObject({ category: "robbery", weapon: "gun", safetyWarning: ["weapon_seen"] });
  });

  it("when the database does not answer, the call is read later and not given up", async () => {
    const id = await takeCall(pool, call(TEXT), o);
    const state = async () => (await pool.query("SELECT ai_state FROM raise112.incident WHERE incident_id = $1", [id])).rows[0].ai_state;
    const later = () => pool.query("UPDATE raise112.incident SET ai_started_at = clock_timestamp() - interval '2 minutes' WHERE incident_id = $1", [id]);
    const real = gateway(REPLY);
    const fails = (e: Error) => ({ ...real, llmRoute: async () => { throw e; } }) as unknown as typeof real;
    await understandPending(pool, fails(new Error("timeout exceeded when trying to connect"))); // no connection free
    expect(await state()).toBe("RUNNING");
    await later();
    await understandPending(pool, fails(new LlmUnavailableError("CLASSIFICATION", "none", "none", "none", "NO_PROMPT"))); // its instructions could not be read
    expect(await state()).toBe("RUNNING");
    await later();
    await understandPending(pool, real);
    expect(await state()).toBe("DONE");
  });

  it("a slow answer holds up no other call, and only so many are read at once", async () => {
    const slowId = await takeCall(pool, call(TEXT), o);
    let answer = () => undefined as void;
    const real = gateway(REPLY);
    const held = { ...real, llmRoute: async (r: never) => (await new Promise<void>((done) => { answer = done; }), real.llmRoute(r)) } as typeof real;
    const running = new Set<Promise<void>>();
    expect(await startReading(pool, held, running)).toBe(1);
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push(await takeCall(pool, call(TEXT, { ref: `S-${i}`, seq: 2 + i }), o));
    const state = async (id: string) => (await pool.query("SELECT ai_state FROM raise112.incident WHERE incident_id = $1", [id])).rows[0].ai_state;
    expect(await startReading(pool, real, running)).toBe(11); // 12 at once, and one is taken
    while (running.size > 1) await new Promise((r) => setTimeout(r, 10));
    expect(await startReading(pool, real, running)).toBe(1);
    while (running.size > 1) await new Promise((r) => setTimeout(r, 10));
    expect(new Set(await Promise.all(ids.map(state)))).toEqual(new Set(["DONE"]));
    expect(await state(slowId)).toBe("RUNNING");
    answer();
    await Promise.all(running);
    expect(await state(slowId)).toBe("DONE");
  });

  it("nothing outside the vocabulary, without a real sentence, or hidden gets in (AC-04-2)", () => {
    const u = readReply(
      {
        first: { category: "terrorism", confidence: 99 }, second: { category: "robbery", confidence: 250 }, safety: { ...NO_SAFETY, weapon_seen: 9, serious_injury: "1" },
        facts: [{ name: "caste", value: "x", sentence: 1 }, { name: "landmark", value: "[PERSON_1] market", sentence: 1 }, { name: "vehicle_colour", value: "unknown", sentence: 1 }, { name: "victim_alone", value: "no", sentence: 1 }, { name: "vehicle_type", value: "Car", sentence: 1 }, { name: "weapon_seen", value: "yes", sentence: 1 }, null],
      },
      ["Only one sentence."],
    );
    expect(u).toEqual({ first: { category: "robbery", confidence: 100 }, second: null, facts: [{ name: "vehicle_type", value: "car", quote: "Only one sentence." }] });
  });

  it("five or more robbers is dacoity", () => {
    const u = readReply({ first: { category: "robbery", confidence: 80 }, safety: NO_SAFETY, facts: [{ name: "offender_count", value: "6-7", sentence: 1 }] }, ["Six or seven men."]);
    expect([u.first?.category, u.second?.category]).toEqual(["dacoity", "robbery"]);
  });

  it("a row left by a stopped server is taken again, and an older answer does not close a newer version", async () => {
    const id = await takeCall(pool, call(TEXT), o);
    await pool.query("UPDATE raise112.incident SET ai_state = 'RUNNING', ai_started_at = now() - interval '2 minutes'");
    const llm = gateway(REPLY);
    const slow = { ...llm, llmRoute: async (r: never) => (await takeCall(pool, call("Second text.", { version: 2 }), o), llm.llmRoute(r)) } as typeof llm;
    expect(await understandPending(pool, slow)).toBe(1);
    expect((await pool.query("SELECT count(*)::int AS n FROM raise112.incident_category WHERE origin = 'AI'")).rows[0].n).toBe(0); // the late answer is dropped (review 4)
    expect((await pool.query("SELECT ai_state FROM raise112.incident WHERE incident_id = $1", [id])).rows[0].ai_state).toBe("PENDING");
  });

  it("an answer that cannot be saved fails once; a row that keeps stopping servers is given up after three tries (review 5)", async () => {
    const id = await takeCall(pool, call(TEXT), o);
    const state = async () => (await pool.query("SELECT ai_state, ai_attempts::int AS n FROM raise112.incident WHERE incident_id = $1", [id])).rows[0];
    await pool.query("ALTER TABLE raise112.incident_fact ADD CONSTRAINT tmp CHECK (name <> 'direction')");
    try {
      await understandPending(pool, gateway(REPLY));
    } finally {
      await pool.query("ALTER TABLE raise112.incident_fact DROP CONSTRAINT tmp");
    }
    expect(await state()).toEqual({ ai_state: "FAILED", n: 1 });
    await pool.query("UPDATE raise112.incident SET ai_state = 'RUNNING', ai_attempts = 3, ai_started_at = now() - interval '2 minutes'");
    expect(await understandPending(pool, gateway(REPLY))).toBe(0);
    expect((await state()).ai_state).toBe("FAILED");
  });

  it("ordinary Hindi is spelled out for the AI; names and unknown words stay hidden", async () => {
    for (const [said, name] of [["मेरा नाम तो सोना है", "sonaa"], ["मैं हंसा बोल रही हूँ", "hansaa"], ["मोहन लाल बोल रहा हूँ", "laal"], ["सोनी घर पर है", "sonee"], ["रोशनी को मार रहा है", "roshanee"], ["काली को बुलाओ", "kaalee"]]) expect(latinHindi(said), said).not.toContain(name);
    expect(latinHindi("वो लाल बाइक पर था")).toBe("vo laal baaik par thaa");
    expect(latinHindi("मेरा नाम ज्योति है, रमेश के पास चाकू था")).toBe("meraa naam ज्योति hai, रमेश ke paas chaakoo thaa");
    const sent: string[] = [];
    await askAi(gateway({ first: { category: "robbery", confidence: 60 }, safety: NO_SAFETY, facts: [] }, sent), "x", "रमेश के पास चाकू था।");
    expect(sent[0]).toContain("chaakoo");
    expect(sent[0]).not.toMatch(/रमेश|ramesh/i);
  });
});

describe("numbers and the AI", () => {
  it("a phone number is hidden however it is said; a vehicle's four digits are not (review 3)", () => {
    const sees = (t: string) => forAi(t).join(" ");
    for (const t of ["नौ आठ चार आठ शून्य एक दो तीन चार पाँच", "nine eight four eight zero one two three four five", "తొమ్మిది ఎనిమిది నాలుగు ఎనిమిది సున్నా ఒకటి రెండు మూడు నాలుగు ఐదు", "nau aath chaar aath, double zero ek do teen chaar", "98480. 12345", "९८४८० १२३४५"]) {
      expect(sees(`Call me on ${t} please`), t).toMatch(/^Call me on [#\s.,]+ please$/);
    }
    for (const t of ["number three three zero six, 3306", "Number 4587", "TS09 4587"]) expect(sees(t)).toBe(t);
  });

  it("a plate or head count that the sentence does not say is dropped (review 6)", () => {
    const read = (quote: string, name: string, value: string) => readReply({ first: { category: "robbery", confidence: 80 }, safety: NO_SAFETY, facts: [{ name, value, sentence: 1 }] }, [quote]);
    expect(read("A man is here.", "vehicle_number", "TS09AB1234").facts).toEqual([]);
    expect(read("A man is here.", "offender_count", "7")).toMatchObject({ first: { category: "robbery" }, facts: [] });
    expect(read("Number is zero nine two one.", "vehicle_number", "0921").facts[0].value).toBe("0921");
    expect(read("నంబర్ 4587", "vehicle_number", "????4587").facts[0].value).toBe("????4587");
    expect(read("నంబర్ 4587", "vehicle_number", "TS4587").facts[0].value).toBe("4587");
    for (const [q, n] of [["ఎనిమిది మంది వచ్చారు", "8"], ["छह थे", "6"], ["Two men", "2"], ["ముగ్గురు వచ్చారు", "3"]]) expect(read(q, "offender_count", n).facts[0]?.value, q).toBe(n);
  });
});

describe("the call taker's word is final", () => {
  it("a correction keeps the original, the new value and who made it, and later readings do not change it (AC-03-2)", async () => {
    const id = await takeCall(pool, call("A man snatched my gold chain."), o);
    expect((await post(`/api/v1/incidents/${id}/category`, { category: "robbery" })).statusCode).toBe(200);
    await takeCall(pool, call("A man snatched my gold chain. He pulled the chain and ran.", { version: 2 }), o);
    const v = await view(id);
    expect(v.data.classification).toMatchObject({ category: "robbery", origin: "CALL_TAKER", suggested: { category: "chain_snatching" } });
    expect(v.data.timeline.find((t: { kind: string }) => t.kind === "CATEGORY")).toMatchObject({ role: "call_taker", body: { before: "chain_snatching", after: "robbery" } });
    expect((await pool.query("SELECT decided_by FROM raise112.incident_category WHERE origin = 'CALL_TAKER'")).rows[0].decided_by).toBe("user-call_taker");
    const audit = (await pool.query("SELECT * FROM raise112.audit_event WHERE action = 'CATEGORY_SET' ORDER BY position DESC LIMIT 1")).rows[0];
    expect(audit).toMatchObject({ actor_id: "user-call_taker", outcome: "ALLOWED", detail: { before: "chain_snatching", after: "robbery" } });
  });

  it("one action removes a fact for good, or confirms it; nothing automatic removes one (AC-04-3)", async () => {
    const text = "He has a knife. The man is hitting him with a stick.";
    const id = await takeCall(pool, call(text), o);
    expect((await view(id)).data.safetyWarning).toContain("weapon_seen");
    await takeCall(pool, call("Please hurry.", { version: 2 }), o);
    expect((await view(id)).data.safetyWarning).toContain("weapon_seen");
    await post(`/api/v1/incidents/${id}/facts`, { name: "weapon_seen", action: "remove" });
    await takeCall(pool, call(text, { version: 3 }), o);
    const v = await view(id);
    expect(v.data.safetyWarning ?? []).not.toContain("weapon_seen");
    expect(v.data.facts.find((f: { name: string }) => f.name === "weapon_seen").status).toBe("REMOVED");
    expect((await post(`/api/v1/incidents/${id}/facts`, { name: "person_held", action: "remove" })).statusCode).toBe(409);
    expect((await post(`/api/v1/incidents/${id}/facts`, { name: "landmark", action: "confirm" })).statusCode).toBe(400);
  });

  it("a corrected value no longer quotes the caller (review 9)", async () => {
    const id = await takeCall(pool, call("He has a knife."), o);
    const weapon = async () => (await view(id)).data.facts.find((f: { name: string }) => f.name === "weapon_type");
    await post(`/api/v1/incidents/${id}/facts`, { name: "weapon_type", action: "confirm" });
    expect(await weapon()).toMatchObject({ value: "knife", quote: "He has a knife.", origin: "RULES" });
    await post(`/api/v1/incidents/${id}/facts`, { name: "weapon_type", action: "confirm", value: "sword" });
    expect(await weapon()).toMatchObject({ value: "sword", quote: null, origin: "CALL_TAKER", status: "CONFIRMED" });
    const state = (nodes: string[]) => mint("dispatcher", nodes).then((t) => app.inject({ method: "GET", url: `/api/v1/incidents/${id}/state`, headers: { authorization: `Bearer ${t}` } }));
    expect((await state([AREA])).json()).toEqual({ aiState: "PENDING", changedAt: expect.any(String), sightings: 0 });
    expect((await state(["ts.com_demo.zon_2"])).statusCode).toBe(404);
  });

  it("only a call taker corrects; dispatcher and field add notes to one timeline (AC-01-3)", async () => {
    const id = await takeCall(pool, call("He has a knife."), o);
    await pool.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) VALUES ($1, 'user-first_responder', 'first_responder', 't')", [id]);
    for (const role of ["dispatcher", "first_responder", "command_centre"]) expect((await post(`/api/v1/incidents/${id}/category`, { category: "other" }, await mint(role))).statusCode, role).toBe(403);
    expect((await post(`/api/v1/incidents/${id}/notes`, { text: "Unit sent" }, await mint("dispatcher"))).statusCode).toBe(201);
    expect((await post(`/api/v1/incidents/${id}/notes`, { text: "At the scene" }, await mint("first_responder"))).statusCode).toBe(201);
    expect((await post(`/api/v1/incidents/${id}/notes`, { text: "x" }, await mint("command_centre"))).statusCode).toBe(403);
    expect((await post(`/api/v1/incidents/${id}/notes`, { text: "  " })).statusCode).toBe(400);
    expect((await post(`/api/v1/incidents/${id}/notes`, { text: "x" }, await mint("dispatcher", ["ts.com_demo.zon_2"]))).statusCode).toBe(404);
    const notes = (await view(id)).data.timeline.filter((t: { kind: string }) => t.kind === "NOTE");
    expect(notes.map((n: { role: string; body: { text: string } }) => [n.role, n.body.text])).toEqual([["first_responder", "At the scene"], ["dispatcher", "Unit sent"]]);
    const own = await view(id, await mint("first_responder"));
    expect(own.data).toMatchObject({ weapon: "knife", safetyWarning: ["weapon_seen"] });
    expect(own.data).not.toHaveProperty("timeline");
    const audited = JSON.stringify((await pool.query("SELECT detail FROM raise112.audit_event WHERE entity_id = $1", [id])).rows);
    expect(audited).not.toMatch(/Unit sent|At the scene|knife/);
  });

  it("two corrections at once are both kept, each with the right 'before'", async () => {
    const id = await takeCall(pool, call("A man snatched my gold chain."), o);
    await Promise.all(["robbery", "other"].map((category) => post(`/api/v1/incidents/${id}/category`, { category })));
    const [last, first] = (await view(id)).data.timeline.filter((t: { kind: string }) => t.kind === "CATEGORY");
    expect(first.body.before).toBe("chain_snatching");
    expect(last.body.before).toBe(first.body.after);
  });
});

describe("the word rules, without any AI", () => {
  it("a denied thing is not a fact, in each language", () => {
    const names = (t: string) => understand(t).facts.map((f) => f.name);
    for (const t of ["He had no knife.", "కత్తి లేదు", "चाकू नहीं था", "kathi ledu", "They stole a kitchen knife set."]) expect(names(t), t).not.toContain("weapon_seen");
    for (const t of ["He had a knife.", "కత్తి ఉంది", "उसके पास चाकू है", "kathi undi"]) expect(names(t), t).toContain("weapon_seen");
  });
  it("a life in danger without an offender is found: drowning, or about to jump", () => {
    for (const s of ["A boy is drowning in the lake near the temple.", "A man is standing on the bridge, he is going to jump.", "చెరువులో బాబు మునిగిపోతున్నాడు.", "పుల్ మీద ఒకడు దూకేస్తానంటున్నాడు.", "नहर में एक लड़का डूब रहा है।", "छत पर एक आदमी कूदने वाला है।", "Ek ladka talab mein doob raha hai.", "Cheruvu lo babu munigipothunnadu.", "There is a fire in the flat above. Two people are trapped.", "घर में आग लग गई है, तीन लोग ऊपर फँसे हुए हैं।", "ఇంట్లో మంటలు వస్తున్నాయి. ముగ్గురు పైన చిక్కుకున్నారు.", "Ghar mein aag lagi hai, teen log phanse hue hain."]) {
      expect(understand(s).facts.map((f) => f.name), s).toContain("serious_injury");
    }
    for (const s of ["Nobody is drowning, the boy is safe.", "The tap is leaking and water stands in our lane.", "I am trapped in traffic near the flyover.", "There was a small fire, nobody is trapped.", "Our house is near the river and children are inside sleeping, there is loud music.", "చెరువు దగ్గర ట్రాఫిక్ లో ఇరుక్కున్నాం"]) expect(understand(s).facts.map((f) => f.name), s).not.toContain("serious_injury");
  });

  const danger = (t: string) => understand(t).facts.map((f) => f.name).filter((f) => (SAFETY_FACTS as readonly string[]).includes(f));
  it("a toy, a denied weapon or the owner's own lock is no danger", () => {
    for (const t of ["మా ఇంటికి తాళం వేసి ఉండగా దొంగలు పడ్డారు", "తాళం వేసి ఉన్న ఇంట్లో దొంగతనం జరిగింది", "మేము తాళం వేసి పెళ్ళికి వెళ్ళాం, వచ్చేసరికి టీవీ లేదు", "My nephew is on the roof with a toy gun.", "उसके पास चाकू-वाकू कुछ नहीं है।", "తాళం వేసిన ఇంటి ముందు ఒకతను నిలబడ్డాడు.", "రాత్రి ఇంటి ముందే తాళం వేసి పెట్టాను, బైక్ లేదు."]) expect(danger(t), t).toEqual([]);
  });
  it.each([
    ["He was released from jail last month he is beating my mother with a rod", "attack_in_progress"],
    ["My ex-husband left two years ago and he is breaking my door with a knife", "attack_in_progress"],
    ["Mera pati do saal pehle chala gaya tha aur ab darwaza tod raha hai chaku lekar", "weapon_seen"],
    ["पति दो साल पहले चला गया था और चाकू लेकर दरवाज़ा तोड़ रहा है", "attack_in_progress"],
    ["Last week he moved in next door and he just stabbed my brother", "weapon_used"],
    ["My daughter was kidnapped last week.", "person_held"],
    ["पिछले हफ्ते मेरी बेटी को अगवा कर लिया", "person_held"],
    ["My daughter was kidnapped last month.", "person_held"],
    ["పోయిన వారం నుంచి మా అమ్మాయిని బంధించి ఉంచారు", "person_held"],
    ["పోయిన నెల నుంచి మా అమ్మాయిని బంధించి ఉంచారు", "person_held"],
    ["నన్ను ఇంట్లో ఉంచి తాళం వేసి వెళ్ళిపోయాడు", "person_held"],
    ["మా అబ్బాయి నన్ను గదిలో పెట్టి బయట తాళం వేసి వెళ్ళాడు.", "person_held"],
    ["నన్ను గదిలో పెట్టి తాళం వేశాడు.", "person_held"],
    ["తాళం వేసిన ఇంట్లో మా అమ్మ ఒక్కతే ఉంది, పిలిస్తే పలకట్లేదు", "person_held"],
    ["తాళం వేసిన ఇంట్లో పాప ఏడుస్తోంది", "person_held"],
    ["నేను ఇంటికి తాళం వేసి వెళ్ళాను వాళ్ళు మా అమ్మాయిని కిడ్నాప్ చేశారు", "person_held"],
    ["ఇంటికి తాళం వేసి వెళ్ళాను తిరిగి వస్తే మా నాన్నని బంధించి కొట్టారు", "person_held"],
    ["తాళం వేసిన ఇంట్లో మనుషులు కేకలు వేస్తున్నారు", "person_held"],
    ["తాళం వేసిన షాపులో కార్మికులు ఉన్నారు", "person_held"],
    ["అత్తగారు ఇంటికి తాళం వేసి ఊరికి వెళ్ళారు, నేను ఇంట్లోనే ఉన్నాను", "person_held"],
    ["మా ఆయన గదికి తాళం వేసి వెళ్ళి పోయాడు, బయటికి రాలేను", "person_held"],
    ["బయట తాళం వేసి ఉంది, మేము బయటికి రాలేము", "person_held"],
    ["తాళం వేసి ఉన్న రూములో నేను ఉన్నాను, బయటికి రాలేకపోతున్నాను", "person_held"],
    ["తాళం వేసిన ఇంట్లో నా కూతురు ఉంది", "person_held"],
    ["తాళం వేసిన రూమ్ లో మా కోడలు ఉంది", "person_held"],
    ["తాళం వేసిన గోడౌన్ లో ఒకాయన ఉండిపోయాడు", "person_held"],
    ["దొంగలు మా ఆవిడని గదికి తాళం వేసి పారిపోయారు", "person_held"],
    ["దొంగలు ఇంటి వాళ్ళని గదిలో వేసి బయట తాళం వేసి వెళ్ళిపోయారు", "person_held"],
    ["దొంగలు వాచ్‌మన్‌ని లోపల ఉంచి తాళం వేసి వెళ్ళారు", "person_held"],
    ["నేను ఆఫీసుకి వెళ్ళాను, మా అత్తకి తాళం వేసి వెళ్ళిపోయారు", "person_held"],
    ["కారు కాలువలో పడి ఇరుక్కుపోయాం", "serious_injury"],
    ["It looked like a toy gun but he fired", "weapon_seen"],
    ["He showed a toy gun but it looked real and he threatened us", "weapon_seen"],
    ["Aag lagi hai, nahi nikal pa rahe hain", "serious_injury"],
    ["కారు కాలువలో పడింది లోపల మనుషులు ఉన్నారు", "serious_injury"],
    ["He came out of jail last month he stabbed my father and ran away", "weapon_used"],
    ["पिछले महीने जेल से छूटा उसने मेरे भाई को चाकू मार दिया", "weapon_used"],
    ["పోయిన సంవత్సరం గొడవ అయ్యింది మా తమ్ముడిని కత్తితో పొడిచాడు రక్తం కారుతోంది", "serious_injury"],
    ["last month he promised to stop, he broke my arm, bleeding heavily", "serious_injury"],
    ["My ex moved out last year he came back with a knife", "weapon_seen"],
    ["Neighbour fought with us last month, his son hit me with a rod", "weapon_used"],
    ["House is on fire and my mother is still inside", "serious_injury"],
    ["ఇల్లు తగలబడుతోంది లోపల పిల్లలు ఉన్నారు", "serious_injury"],
    ["घर जल रहा है अंदर बच्चे हैं", "serious_injury"],
    ["The car fell into the canal, people are inside", "serious_injury"],
    ["అమ్మాయి బిల్డింగ్ మీద నుంచి దూకుతానంటోంది", "serious_injury"],
    ["There is a man with a gun at the toy shop.", "weapon_seen"],
    ["He threw a toy at me and he has a knife.", "weapon_seen"],
    ["He has a toy gun and a real knife.", "weapon_seen"],
    ["బొమ్మ తుపాకి కాదు నిజమైన తుపాకి ఉంది", "weapon_seen"],
    ["అది బొమ్మ తుపాకి కాదు.", "weapon_seen"],
    ["It is not a toy gun.", "weapon_seen"],
    ["It is not a toy, he has a gun.", "weapon_seen"],
    ["Last month he hit me, and now he is here again with a knife.", "weapon_seen"],
    ["पिछले हफ्ते भी आया था, आज फिर चाकू लेकर आया है।", "weapon_seen"],
    ["Last week he only shouted. Today he has a knife.", "weapon_seen"],
    ["A month ago he got a gun, he is pointing it at my wife", "weapon_seen"],
  ])("a danger stays one beside the past, a toy or a lock: %s", (t, fact) => expect(danger(t)).toContain(fact));

  it("every fact quotes the call, and the names are known ones", () => {
    for (const c of loadCalls("tuning")) for (const f of understand(c.text).facts) expect([c.text.includes(f.quote), FACTS.includes(f.name)], `${c.id} ${f.name}`).toEqual([true, true]);
  });
  it("stays right on the calls it was tuned on; the honest measure is scripts/measure-understanding.ts", () => {
    const calls = loadCalls("tuning");
    const s = scoreCalls(calls, new Map(calls.map((c) => [c.id, understand(c.text)])));
    expect(s.all.first).toBeGreaterThanOrEqual(95);
    expect(s.safetyFacts.foundPct).toBeGreaterThanOrEqual(95);
  });
});
