// RAISE-112 P14, demo version: a spoken call becomes text phrase by phrase, from the made-up callers only.
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import { readLiveCalls, readLiveSound, readRecording, type SourceConfig } from "@puda/api-integrations";
import { RECORDINGS } from "../../../raise112-simulator/src/recordings";
import { buildSimulator } from "../../../raise112-simulator/src/server";
import { buildRaiseApp } from "../app";
import { endSilent, GAP, languageOf, listen, newListening, type ListenOptions } from "../speech/listen";
import { asWav, nextPhrase, PER_MS } from "../speech/phrases";
import { createTranscriber, SpeechFault } from "../speech/transcribe";
import { understand } from "../understanding/rules";

const KEY = "k".repeat(40);
const pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL });
/** quiet and voice, in ms by turns, beginning with quiet */
const sound = (...parts: number[]) => Buffer.concat(parts.map((ms, n) => {
  const b = Buffer.alloc(ms * PER_MS);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE((i / 2) % 2 ? (n % 2 ? 3000 : 30) : (n % 2 ? -3000 : -30), i);
  return b;
}));

describe("where a phrase ends", () => {
  it("is where the caller pauses, and not at a breath", () => {
    expect(nextPhrase(sound(1000, 1500, 400, 1000, 800), false)).toEqual({ fromMs: 800, toMs: 4100 });
  });
  it("is not known while the caller is speaking, but is when they hang up", () => {
    expect(nextPhrase(sound(500, 1500, 300), false)).toBeNull();
    expect(nextPhrase(sound(500, 1500, 300), true)).toEqual({ fromMs: 300, toMs: 2200 });
  });
  it("a click or silence is no phrase", () => {
    expect(nextPhrase(sound(500, 40, 3000), true)).toBeNull();
    expect(nextPhrase(sound(5000), true)).toBeNull();
    expect(nextPhrase(Buffer.alloc(0), true)).toBeNull();
  });
  it("hears a whisper on a quiet line, and takes a noisy line for no voice", () => {
    const at = (level: number, ms: number) => { const b = Buffer.alloc(ms * PER_MS); for (let i = 0; i < b.length; i += 2) b.writeInt16LE((i / 2) % 2 ? level : -level, i); return b; };
    expect(nextPhrase(Buffer.concat([at(20, 1000), at(160, 1500), at(20, 1000)]), false)).toEqual({ fromMs: 800, toMs: 2700 });
    expect(nextPhrase(at(200, 5000), true)).toBeNull();
  });
  it("comes after 12 seconds without a pause, at the quietest moment", () => {
    const p = nextPhrase(sound(0, 10_000, 100, 5000), false)!;
    expect(p.toMs).toBeGreaterThanOrEqual(10_000);
    expect(p.toMs).toBeLessThanOrEqual(10_100);
  });
});

it("names the language only when it is sure", () => {
  expect([languageOf(""), languageOf("Hello sir, please come fast to the market"), languageOf("డెమో నగర్")]).toEqual([null, null, null]);
  expect(languageOf("Hello sir, ఇద్దరు మనుషులు నల్ల బైక్ మీద వచ్చి")).toBe("te-IN");
  expect(languageOf("मैं डेमो बस स्टॉप से घर जा रही हूँ")).toBe("hi-IN");
  expect(languageOf("ఇద్దరు మనుషులు నల్ల బైక్ मैं डेमो बस स्टॉप से घर")).toBeNull();
});

describe("the speech service", () => {
  const ask = (reply: object, status = 200) => {
    const sent: { url: string; init: RequestInit }[] = [];
    const t = createTranscriber({ key: "SECRET", fetchFn: (async (url: string, init: RequestInit) => (sent.push({ url, init }), Response.json(reply, { status }))) as typeof fetch });
    return { t, sent };
  };
  const answer = (text: string, finishReason = "STOP") => ({ candidates: [{ finishReason, content: { parts: [{ text }] } }] });
  it("gets the sound, and the language when it is known; the key is not in the address", async () => {
    const { t, sent } = ask(answer(" He has\na knife. "));
    expect(await t(sound(100, 300), "te-IN")).toBe("He has a knife.");
    const body = JSON.parse(String(sent[0].init.body));
    expect(body.generationConfig.audioTranscriptionConfig.languageCodes).toEqual(["te-IN"]);
    expect(Buffer.from(body.contents[0].parts[0].inlineData.data, "base64").equals(asWav(sound(100, 300)))).toBe(true);
    expect(sent[0].url).not.toContain("SECRET");
    await t(sound(100, 300), null);
    expect(JSON.parse(String(sent[1].init.body)).generationConfig).toBeUndefined();
  });
  it("no words is an answer; an error, a refusal and an empty reply are not", async () => {
    expect(await ask({ candidates: [{ finishReason: "STOP" }] }).t(sound(100), null)).toBe("");
    for (const [r, s] of [[{}, 500], [{}, 200], [answer("half", "SAFETY"), 200]] as const) await expect(ask(r, s).t(sound(100), null)).rejects.toThrow("speech service");
  });
});

describe("a spoken call", () => {
  let clock = Date.now();
  const sim = buildSimulator({ key: KEY, now: () => new Date(clock) });
  let up = true;
  const feed = (mode: SourceConfig["mode"] = "simulator"): SourceConfig => ({
    baseUrl: "http://localhost", key: KEY, mode,
    fetchImpl: (async (u: string, i: RequestInit) => {
      if (!up) throw new Error("down");
      const at = new URL(u);
      const r = await sim.inject({ method: (i.method ?? "GET") as "GET", url: at.pathname + at.search, headers: i.headers as Record<string, string>, ...(i.body ? { payload: String(i.body) } : {}) });
      return new Response(r.payload, { status: r.statusCode });
    }) as typeof fetch,
  });
  const start = async (recording: string) => (await sim.inject({ method: "POST", url: "/scenarios/spoken-call", headers: { authorization: `Bearer ${KEY}` }, payload: { recording } })).json().ref as string;
  /** says the true words of the call, phrase by phrase */
  const reader = (recording: string) => {
    const words = RECORDINGS[recording].lines.filter(([who]) => who === "caller").map(([, x]) => x);
    let n = 0;
    return async () => words[n++] ?? "";
  };
  const o = (transcribe: ListenOptions["transcribe"], ai = false): ListenOptions => ({ feed: feed(), area: "ts.com_demo", ai, transcribe });
  /** lets the clock run in steps, as the server does in life */
  const run = async (opts: ListenOptions, seconds: number, l = newListening()) => {
    for (let i = 0; i < seconds * 2; i++) {
      await listen(pool, opts, l);
      await Promise.all(l.now.values());
      clock += 500;
    }
  };
  const row = async (ref: string) => (await pool.query("SELECT incident_id, source_version::int AS version, data, ai_state, risk_rank, area_path FROM raise112.incident WHERE source_ref = $1", [ref])).rows[0];
  const facts = async (id: string) => (await pool.query("SELECT name FROM raise112.incident_fact WHERE incident_id = $1 ORDER BY name", [id])).rows.map((r) => r.name as string);
  beforeAll(ensureTestPlatformKey);
  beforeEach(async () => {
    [clock, up] = [clock + 3_600_000, true];
    await pool.query("DELETE FROM raise112.incident");
  });
  afterAll(async () => { await sim.close(); await pool.end(); });

  it("is on the list before a word is understood, and grows while the caller speaks", async () => {
    const ref = await start("chain-snatching-te");
    const opts = o(reader("chain-snatching-te"));
    await run(opts, 0.5);
    const at0 = await row(ref);
    expect(at0).toMatchObject({ version: 1, area_path: "ts.com_demo.zon_1.sdv_11.ps_01", data: { transcript: "", speech: { state: "LISTENING", missed: 0 }, place: { text: "Demo Market, gate 2" } } });
    await run(opts, 9);
    const part = (await row(ref)).data;
    expect(part.transcript).toContain("గొలుసు");
    expect(part.transcript).not.toContain("కత్తి");
    await run(opts, 30);
    const end = await row(ref);
    expect(end.data.speech).toMatchObject({ state: "DONE", missed: 0 });
    expect(end.data.transcript).toContain("కత్తి");
    expect(end.risk_rank).toBeGreaterThan(at0.risk_rank);
    expect(await facts(end.incident_id)).toEqual(expect.arrayContaining(["weapon_seen", "vehicle_type"]));
    const lines = await pool.query("SELECT count(*)::int AS n FROM raise112.incident_update WHERE incident_id = $1 AND kind = 'CALL'", [end.incident_id]);
    expect(lines.rows[0].n).toBe(1); // not one line for every phrase
  });

  it("hears the caller only: the call taker's question about weapons is no fact", async () => {
    const ref = await start("chain-snatching-te");
    clock += 60_000;
    const whole = await readRecording(feed(), ref);
    const caller = await readLiveSound(feed(), ref, 0);
    expect([whole.atMs, caller.over]).toEqual([null, true]);
    const wav = Buffer.from(whole.wav, "base64");
    expect(Math.abs(caller.sound.length - (wav.length - 44) / 2)).toBeLessThan(PER_MS); // one of the two sides
    // the call taker speaks first: that second is loud on the right and only line noise on the left
    const loudness = (b: Buffer, step: number, from: number) => { let n = 0, sum = 0; for (let i = from; i < from + 16_000; i += step) sum += Math.abs(b.readInt16LE(i)), n++; return sum / n; };
    expect(loudness(wav, 4, 44 + 2 + 16_000)).toBeGreaterThan(500);
    expect(loudness(caller.sound, 2, 8000)).toBeLessThan(100);
  });

  it("nobody hears what has not been said yet", async () => {
    const ref = await start("followed-hi");
    clock += 3000;
    const r = await readLiveSound(feed(), ref, 0);
    expect([r.sound.length, r.over]).toEqual([3000 * PER_MS, false]);
    expect((await readRecording(feed(), ref)).atMs).toBe(3000);
  });

  it("a phrase that cannot be understood is marked, and the rest still comes", async () => {
    const ref = await start("followed-hi");
    const right = reader("followed-hi");
    let n = 0;
    await run({ ...o(async () => { if (++n <= 1) throw new SpeechFault("speech service: 500"); return right(); }), giveUpMs: 0 }, 40);
    const { data } = await row(ref);
    expect(data.speech).toMatchObject({ state: "DONE", missed: 1 });
    expect(data.transcript.startsWith(`${GAP}\n`)).toBe(true);
    expect(data.transcript.split("\n").length).toBeGreaterThan(3);
  });

  it("voices of which no word is understood are not passed over in silence", async () => {
    const ref = await start("followed-hi");
    await run(o(async () => ""), 40);
    const { data } = await row(ref);
    expect(data.speech.state).toBe("DONE");
    expect(data.speech.missed).toBeGreaterThanOrEqual(4);
    expect(data.transcript).toContain(GAP);
  });

  it("an outage of a few seconds costs no words, and the service is not asked without a pause", async () => {
    const ref = await start("followed-hi");
    clock += 60_000; // the whole call is there
    const right = reader("followed-hi");
    const began = Date.now();
    let asked = 0;
    const opts = o(async () => { asked++; if (Date.now() - began < 2000) throw new SpeechFault("speech service: 429"); return right(); });
    const l = newListening();
    for (const end = began + 15_000; Date.now() < end && (await row(ref))?.data.speech.state !== "DONE";) {
      await listen(pool, opts, l);
      await new Promise((r) => setTimeout(r, 50));
    }
    const { data } = await row(ref);
    expect(data).toMatchObject({ speech: { state: "DONE", missed: 0 }, transcript: expect.stringContaining("पीछा") });
    expect(asked).toBeLessThan(12);
  });

  it("two servers, one of them without the speech service: the right words win", async () => {
    const ref = await start("chain-snatching-te");
    clock += 60_000;
    const [bad, good] = [newListening(), newListening()];
    const right = reader("chain-snatching-te");
    const slow = o(async () => { await new Promise((r) => setTimeout(r, 700)); return right(); });
    const broken = o(async () => { throw new SpeechFault("speech service: 500"); });
    for (const end = Date.now() + 15_000; Date.now() < end && (await row(ref))?.data.speech.state !== "DONE";) {
      await listen(pool, broken, bad);
      await listen(pool, slow, good);
      await new Promise((r) => setTimeout(r, 50));
    }
    await Promise.all([...bad.now.values(), ...good.now.values()]);
    expect((await row(ref)).data).toMatchObject({ speech: { state: "DONE", missed: 0 }, transcript: expect.stringContaining("కత్తి") });
  });

  it("an early reading by the AI does not stand in the way of what the caller says later", async () => {
    const ref = await start("chain-snatching-te");
    const said = ["Hello, please help me.", "He took my purse and money at knife point, it was a robbery."];
    let n = 0;
    const opts = o(async () => said[n++] ?? "Please come.", true);
    await run(opts, 9);
    const id = (await row(ref)).incident_id;
    await pool.query("INSERT INTO raise112.incident_category (incident_id, source_version, origin, category, confidence, made_with) SELECT incident_id, source_version, 'AI', 'other', 90, 'test' FROM raise112.incident WHERE incident_id = $1", [id]);
    await run(opts, 30);
    await pool.query("UPDATE raise112.incident SET ai_state = 'FAILED' WHERE incident_id = $1", [id]);
    expect((await pool.query("SELECT category FROM raise112.incident WHERE incident_id = $1", [id])).rows[0].category).toBe("robbery");
  });

  it("goes on after a restart, and two servers do not double a word", async () => {
    const ref = await start("house-fire-en");
    // the answer depends on the sound alone, as with the real service
    const said = async (b: Buffer) => `phrase of ${b.length}.`;
    for (let i = 0; i < 80; i++) {
      const [a, b] = [newListening(), newListening()]; // nothing is remembered from one step to the next
      await Promise.all([listen(pool, o(said), a), listen(pool, o(said), b)]);
      await Promise.all([...a.now.values(), ...b.now.values()]);
      clock += 500;
    }
    const { data } = await row(ref);
    const lines = data.transcript.split("\n");
    expect(data.speech.state).toBe("DONE");
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(new Set(lines).size).toBe(lines.length);
  });

  it("one slow phrase holds up no other call", async () => {
    const [slow, quick] = [await start("house-fire-en"), await start("loud-music-mixed")];
    const l = newListening();
    let release: () => void = () => undefined;
    const right = reader("loud-music-mixed");
    let first = true;
    const opts = o(() => (first ? ((first = false), new Promise<string>((r) => { release = () => r("late words"); })) : right()));
    for (let i = 0; i < 80; i++) {
      await listen(pool, opts, l);
      await new Promise((r) => setTimeout(r, 25));
      clock += 500;
    }
    const states = [(await row(slow)).data.speech.state, (await row(quick)).data.speech.state].sort();
    expect(states).toEqual(["DONE", "LISTENING"]);
    release();
    await Promise.all(l.now.values());
  });

  it("says so when the sound stops coming, and goes on if it returns", async () => {
    const ref = await start("followed-hi");
    const opts = o(reader("followed-hi"));
    await run(opts, 8);
    up = false;
    await pool.query("UPDATE raise112.incident SET updated_at = clock_timestamp() - interval '31 seconds' WHERE source_ref = $1", [ref]);
    await pool.query("UPDATE raise112.incident SET received_at = clock_timestamp() - interval '3 hours' WHERE source_ref = $1", [ref]); // however old it is
    await endSilent(pool);
    expect((await row(ref)).data.speech.state).toBe("CUT");
    up = true;
    await run(opts, 40);
    expect((await row(ref)).data.speech.state).toBe("DONE");
  });

  it("the AI waits for words, and reads the last ones too", async () => {
    const ref = await start("house-fire-en");
    const opts = o(reader("house-fire-en"), true);
    await run(opts, 0.5);
    expect((await row(ref)).ai_state).toBe("NONE");
    await run(opts, 9);
    expect((await row(ref)).ai_state).toBe("PENDING");
    await pool.query("UPDATE raise112.incident SET ai_state = 'DONE' WHERE source_ref = $1", [ref]);
    await run(opts, 30);
    expect(await row(ref)).toMatchObject({ ai_state: "PENDING", data: { speech: { state: "DONE" } } });
  });

  it("a real 112 system is never asked for sound", async () => {
    const real = feed("real" as SourceConfig["mode"]);
    expect((await readLiveCalls(real)).status).toBe("refused");
    expect((await readLiveSound(real, "x", 0)).status).toBe("refused");
    expect((await readRecording(real, "x")).status).toBe("refused");
  });

  describe("over the API", () => {
    const call = async (role: string, method: "GET" | "POST", url: string, body?: object, speech = true) => {
      const app = await buildRaiseApp({ pool, demo: feed(), speech, logger: false });
      const token = await mintTestAccessToken({ audience: "raise112", sub: `u-${role}`, username: role, roles: [role], tenant: "telangana-police", nodes: ["ts.com_demo"] });
      const r = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(body ? { payload: body } : {}) });
      await app.close();
      return { status: r.statusCode, body: r.json() };
    };
    it("an administrator chooses one of the known recordings, and it is on record", async () => {
      expect((await call("administrator", "GET", "/api/v1/demo")).body).toEqual({ available: true, speech: true });
      expect((await call("administrator", "POST", "/api/v1/demo", { start: "spoken", recording: "followed-hi" })).status).toBe(201);
      expect((await readLiveCalls(feed())).calls).toHaveLength(1);
      for (const bad of [{ start: "spoken" }, { start: "spoken", recording: "../secrets" }]) expect((await call("administrator", "POST", "/api/v1/demo", bad)).status).toBe(400);
      expect((await call("call_taker", "POST", "/api/v1/demo", { start: "spoken", recording: "followed-hi" })).status).toBe(403);
      expect(await call("administrator", "POST", "/api/v1/demo", { start: "spoken", recording: "followed-hi" }, false)).toMatchObject({ status: 409, body: { error: { code: "NO_SPEECH" } } });
      const a = await pool.query("SELECT detail FROM raise112.audit_event WHERE action = 'DEMO_START' AND outcome = 'ALLOWED' ORDER BY position DESC LIMIT 1");
      expect(a.rows[0].detail).toEqual({ start: "spoken", recording: "followed-hi" });
    });
    it("every recording on the screen exists in the simulator", async () => {
      const shown = [...fs.readFileSync(path.join(__dirname, "../../../raise112-ui/src/api.ts"), "utf8").match(/RECORDINGS = \[(.*?)\]/)![1].matchAll(/"(.*?)"/g)].map((m) => m[1]);
      expect(shown.sort()).toEqual(Object.keys(RECORDINGS).sort());
      for (const recording of shown) expect((await call("administrator", "POST", "/api/v1/demo", { start: "spoken", recording })).status).toBe(201);
    });
    it("only those who get the caller's number may listen, and every listening is on record", async () => {
      const ref = await start("followed-hi");
      await run(o(reader("followed-hi")), 1);
      const id = (await row(ref)).incident_id;
      for (const role of ["call_taker", "dispatcher"]) {
        expect((await call(role, "POST", `/api/v1/incidents/${id}/view`, {})).body.can.sound).toBe(true);
        const r = await call(role, "POST", `/api/v1/incidents/${id}/sound`, {});
        expect(r.status).toBe(200);
        expect(Buffer.from(r.body.wav, "base64").toString("latin1", 0, 4)).toBe("RIFF");
      }
      for (const role of ["supervisor", "command_centre"]) {
        expect((await call(role, "POST", `/api/v1/incidents/${id}/view`, {})).body.can.sound).toBe(false);
        expect((await call(role, "POST", `/api/v1/incidents/${id}/sound`, {})).status).toBe(403);
      }
      expect((await call("first_responder", "POST", `/api/v1/incidents/${id}/sound`, {})).status).toBe(404);
      const a = await pool.query("SELECT outcome FROM raise112.audit_event WHERE action = 'SOUND_HEARD' AND entity_id = $1", [id]);
      expect(a.rows.filter((x) => x.outcome === "ALLOWED")).toHaveLength(2);
      expect(a.rows.filter((x) => x.outcome === "DENIED")).toHaveLength(3);
      up = false;
      expect(await call("call_taker", "POST", `/api/v1/incidents/${id}/sound`, {})).toMatchObject({ status: 503, body: { error: { code: "SOUND_UNAVAILABLE" } } });
    });
  });
});

it("people inside a building with a fire are in danger to life, also by the word lists", () => {
  const has = (text: string) => understand(text).facts.some((f) => f.name === "serious_injury");
  expect(has("Hello, there is a fire in our building.\nMy grandmother is still inside.")).toBe(true);
  expect(has("The stairs are full of smoke. My father is inside.")).toBe(true);
  expect(has("మా ఇంట్లో అగ్నిప్రమాదం జరిగింది. లోపల పిల్లలు ఉన్నారు.")).toBe(true);
  const nearby = (text: string) => understand(text).facts.some((f) => f.name === "offender_nearby");
  for (const x of ["The robber is still inside the shop. There is a fire station opposite.", "He is still inside with a knife. The kitchen is on fire."]) expect(nearby(x), x).toBe(true);
  expect(has("The robber is still inside the shop. There is a fire station opposite.")).toBe(false);
  expect(has("There is a fire in our building. My grandmother is trapped inside.")).toBe(true);
  expect(has("The thief is still inside the shop.")).toBe(false);
  expect(has("There is no fire. My grandmother is still inside.")).toBe(false);
});
