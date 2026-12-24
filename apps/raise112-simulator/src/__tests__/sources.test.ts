// The contract every source must meet, run through the real connector over HTTP. P13 points the same tests at real systems.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { askSource, askSources, SOURCE_IDS, type SourceConfig, type SourceId, type SourceQuery } from "@puda/api-integrations";
import { buildCity, metresBetween, SCENE } from "../data";
import { buildSimulator, plateMatches } from "../server";

const KEY = "k".repeat(40);
let app: FastifyInstance;
let cfg: SourceConfig;
const query = (o: Partial<SourceQuery> = {}): SourceQuery => ({ incidentId: "I-1", at: new Date().toISOString(), category: "chain_snatching", location: { ...SCENE, radiusM: 3000 }, ...o });
const send = (method: "GET" | "POST" | "PUT", url: string, payload?: object, key = KEY) => app.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload ? { payload } : {}) });
const fault = (s: SourceId, f: string, delayMs = 5000) => send("PUT", `/faults/${s}`, { fault: f, delayMs });

beforeAll(async () => {
  app = buildSimulator({ key: KEY });
  await app.listen({ port: 0, host: "127.0.0.1" });
  cfg = { baseUrl: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, key: KEY, mode: "simulator", timeoutMs: Object.fromEntries(SOURCE_IDS.map((s) => [s, 400])) };
});
afterAll(() => app.close());
beforeEach(async () => {
  for (const s of SOURCE_IDS) await fault(s, "none");
});

describe.each(SOURCE_IDS)("contract: %s", (s) => {
  it("answers with valid records inside the radius, each with record time and confidence", async () => {
    const a = await askSource(cfg, s, query());
    expect(a).toMatchObject({ source: s, status: "ok", rejected: 0, mode: "simulator" });
    expect(a.records.length).toBeGreaterThan(0);
    for (const r of a.records) {
      expect(Date.parse(r.recordTime)).toBeLessThanOrEqual(Date.parse(a.retrievedAt) + 1000);
      expect(metresBetween(SCENE, r.data as typeof SCENE)).toBeLessThanOrEqual(3000);
    }
  });

  it.each([["slow", "timeout"], ["down", "unavailable"], ["refused", "refused"], ["malformed", "malformed"]])("%s is reported as %s, in time, without records", async (f, status) => {
    await fault(s, f);
    const a = await askSource(cfg, s, query());
    expect([a.status, a.records]).toEqual([status, []]);
    expect(a.tookMs).toBeLessThan(900);
  });

  it("one bad record is dropped and counted; the rest are kept", async () => {
    const whole = await askSource(cfg, s, query());
    await fault(s, "bad_records");
    const a = await askSource(cfg, s, query());
    expect([a.status, a.rejected, a.records.length]).toEqual(["ok", 1, whole.records.length - 1]);
  });
});

describe("all sources together", () => {
  it("a slow, a dead and a broken source do not delay or stop the others", async () => {
    await fault("cctns", "slow");
    await fault("offenders", "down");
    await fault("cameras", "malformed");
    const landed: string[] = [];
    const answers = await askSources(cfg, SOURCE_IDS, query(), (a) => void landed.push(a.source));
    expect(Object.fromEntries(answers.map((a) => [a.source, a.status]))).toEqual({ calls112: "ok", cctns: "timeout", techdatum: "ok", offenders: "unavailable", cameras: "malformed", vehicles: "ok", units: "ok" });
    expect(landed.at(-1)).toBe("cctns");
    for (const a of answers.filter((x) => x.status === "ok")) expect(a.tookMs, a.source).toBeLessThan(300);
  });

  it("nobody listening is 'unavailable', not an exception", async () => {
    expect((await askSource({ ...cfg, baseUrl: "http://127.0.0.1:9" }, "cctns", query())).status).toBe("unavailable");
  });
});

describe("what a source may send", () => {
  const reply = async (body: string, headers = {}, status = 200) => {
    const srv = createServer((_q, r) => r.writeHead(status, headers).end(body)).listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    try {
      return await askSource({ ...cfg, baseUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` }, "offenders", query());
    } finally {
      srv.close();
    }
  };
  const person = { personRef: "P", name: "Demo", categories: ["robbery"], custody: "free" };
  const rec = (data: object, recordTime = new Date().toISOString()) => JSON.stringify({ source: "offenders", records: [{ id: "1", recordTime, confidence: 1, data }] });

  it("religion, caste, gender and community never get through (AC-07-3)", async () => {
    const a = await reply(rec({ ...person, religion: "x", caste: "x", gender: "x", community: "x" }));
    expect(a.records[0].data).toEqual(person);
  });
  it("a record from the future, another source's answer, a huge answer and a redirect are refused", async () => {
    expect((await reply(rec(person, new Date(Date.now() + 3_600_000).toISOString()))).status).toBe("malformed");
    expect((await reply(JSON.stringify({ source: "cctns", records: [] }))).status).toBe("malformed");
    expect((await reply("x".repeat(3 * 1024 * 1024))).status).toBe("malformed");
    expect((await reply("", { location: "http://127.0.0.1:9/" }, 302)).status).toBe("unavailable");
  });
  it("an empty answer is a real answer", async () => {
    expect(await reply(JSON.stringify({ source: "offenders", records: [] }))).toMatchObject({ status: "ok", records: [] });
  });
});

describe("simulator", () => {
  it("needs the key everywhere except health, and refuses a short one", async () => {
    for (const [m, u] of [["GET", "/feeds/112"], ["POST", "/scenarios/chain-snatching"], ["PUT", "/faults/cctns"], ["POST", "/sources/cctns/query"]] as const) expect((await send(m, u, undefined, "wrong")).statusCode, u).toBe(401);
    expect((await app.inject("/health")).statusCode).toBe(200);
    expect(() => buildSimulator({ key: "short" })).toThrow(/RAISE112_SIM_KEY/);
  });

  it("the same seed gives the same city, without a dialable number", () => {
    expect(buildCity(1)).toEqual(buildCity(1));
    expect(buildCity(1)).not.toEqual(buildCity(2));
    const texts = JSON.stringify(buildCity()).match(/"[^"]*"/g)!;
    expect(texts.filter((t) => /\+91|[6-9]\d{9}/.test(t))).toEqual([]);
  });

  it("holds the scripted scenario: two similar FIRs within 2 km, one call 40 minutes ago, one offender released 21 days ago", async () => {
    const near = query({ location: { ...SCENE, radiusM: 2200 } });
    const ids = async (s: SourceId) => (await askSource(cfg, s, near)).records.map((r) => r.id);
    expect(await ids("cctns")).toEqual(expect.arrayContaining(["FIR-S1", "FIR-S2"]));
    expect(await ids("calls112")).toContain("CALL-S1");
    const off = (await askSource(cfg, "offenders", near)).records.find((r) => r.id === "OFF-S1")!;
    expect(off.data.releasedOn).toBe(new Date(Date.now() - 21 * 86_400_000).toISOString().slice(0, 10));
  });

  it("finds a vehicle by partial number, and by last four digits with colour and type (AC-10-1)", async () => {
    const find = async (params: Record<string, string>) => (await askSource(cfg, "vehicles", query({ location: null, params }))).records.map((r) => r.data.registration);
    expect(await find({ plate: "TS09 ?? 4587" })).toEqual(["TS09XX4587"]);
    expect(await find({ last4: "4587", colour: "black", type: "motorcycle" })).toEqual(["TS09XX4587"]);
    expect(await find({ last4: "4587", colour: "red" })).toEqual([]);
    expect(plateMatches("TS09 ? 4587", "TS09XX4587")).toBe(false);
  });

  it("the 112 feed gives each call once, in order, with updates as new versions", async () => {
    const start = (await send("GET", "/feeds/112")).json();
    const c = (await send("POST", "/scenarios/chain-snatching")).json();
    await send("POST", "/feeds/112", { ref: c.ref, version: 2, text: "The caller is hurt." });
    const page = (await send("GET", `/feeds/112?after=${start.nextAfter}`)).json();
    expect(page.items.map((i: { ref: string; version: number }) => [i.ref, i.version])).toEqual([[c.ref, 1], [c.ref, 2]]);
    expect((await send("GET", `/feeds/112?after=${page.nextAfter}`)).json()).toMatchObject({ epoch: start.epoch, items: [] });
  });
});
