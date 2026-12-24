// RAISE-112 P04: feed -> incident -> understanding -> call taker's decisions. Real Postgres and the real simulator over HTTP.
import type { AddressInfo } from "node:net";
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import type { SourceConfig } from "@puda/api-integrations";
import { buildSimulator } from "../../../raise112-simulator/src/server";
import { buildRaiseApp } from "../app";
import { loadConfig } from "../config";
import { pollFeed, repeat, takeCall, type IntakeOptions } from "../intake/intake";
import { askAi, createRaiseLlm, readReply, understandPending } from "../understanding/ai";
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
  await pool.query("DELETE FROM raise112.incident; DELETE FROM raise112.intake_cursor");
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
    expect(v.data.timeline.map((t: { kind: string }) => t.kind)).toEqual(["CALL"]);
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
    expect(await count("SELECT count(*) FROM raise112.incident_update")).toBe(1);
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
    expect(v.data.classification).toMatchObject({ category: "robbery", origin: "AI", confidence: 70, second: { category: "chain_snatching" } });
    expect(v.data.facts.find((f: { name: string }) => f.name === "direction").quote).toBe("Two men on a black motorcycle took my chain.");
    expect((await pool.query("SELECT origin FROM raise112.incident_category ORDER BY category_id")).rows.map((r) => r.origin)).toEqual(["RULES", "AI"]);
    const log = (await pool.query("SELECT prompt_version, prediction::text AS p FROM raise112.model_prediction_log ORDER BY prediction_id DESC LIMIT 1")).rows[0];
    expect(log.prompt_version).toBe("CLASSIFICATION@1");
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
    expect((await pool.query("SELECT ai_state FROM raise112.incident WHERE incident_id = $1", [id])).rows[0].ai_state).toBe("PENDING");
  });

  it("ordinary Hindi is spelled out for the AI; names and unknown words stay hidden", async () => {
    expect(latinHindi("मेरा नाम ज्योति है, रमेश के पास चाकू था")).toBe("meraa naam ज्योति hai, रमेश ke paas chaakoo thaa");
    const sent: string[] = [];
    await askAi(gateway({ first: { category: "robbery", confidence: 60 }, safety: NO_SAFETY, facts: [] }, sent), "x", "रमेश के पास चाकू था।");
    expect(sent[0]).toContain("chaakoo");
    expect(sent[0]).not.toMatch(/रमेश|ramesh/i);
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
