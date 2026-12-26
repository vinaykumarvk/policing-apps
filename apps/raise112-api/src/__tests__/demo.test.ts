// RAISE-112 P12: the made-up call can be started by an administrator, and only while the simulator stands in for 112.
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import type { SourceConfig } from "@puda/api-integrations";
import { buildSimulator } from "../../../raise112-simulator/src/server";
import { buildRaiseApp } from "../app";
import { loadConfig } from "../config";

const KEY = "k".repeat(40);
const pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL });
const sim = buildSimulator({ key: KEY });
let asked = 0;
let up = true;
const feed = (mode: SourceConfig["mode"]): SourceConfig => ({
  baseUrl: "http://localhost", key: KEY, mode,
  fetchImpl: (async (u: string, i: RequestInit) => {
    asked++;
    if (!up) throw new Error("down");
    const r = await sim.inject({ method: "POST", url: new URL(u).pathname, headers: i.headers as Record<string, string>, payload: String(i.body) });
    return new Response(r.payload, { status: r.statusCode });
  }) as typeof fetch,
});
const calls = async () => (await sim.inject({ url: "/feeds/112", headers: { authorization: `Bearer ${KEY}` } })).json().items.length;
const ask = async (f: SourceConfig | undefined, role: string, body?: object) => {
  const app = await buildRaiseApp({ pool, demo: f, logger: false });
  const token = await mintTestAccessToken({ audience: "raise112", sub: `u-${role}`, username: role, roles: [role], tenant: "telangana-police", nodes: ["ts.com_demo"] });
  const r = await app.inject({ method: body ? "POST" : "GET", url: "/api/v1/demo", headers: { authorization: `Bearer ${token}` }, ...(body ? { payload: body } : {}) });
  await app.close();
  return { status: r.statusCode, body: r.json() };
};
const audited = async () => (await pool.query("SELECT actor_id, outcome, detail FROM raise112.audit_event WHERE action = 'DEMO_START' ORDER BY position")).rows;
beforeAll(ensureTestPlatformKey);
afterAll(async () => { await sim.close(); await pool.end(); });

it("an administrator starts the call and the sighting, and both are on record", async () => {
  expect((await ask(feed("simulator"), "administrator")).body).toEqual({ available: true, speech: false });
  expect((await ask(feed("simulator"), "administrator", { start: "call" })).status).toBe(201);
  expect(await calls()).toBe(1);
  expect((await ask(feed("simulator"), "administrator", { start: "sighting" })).status).toBe(201);
  expect((await audited()).map((a) => [a.outcome, a.detail.start])).toEqual([["ALLOWED", "call"], ["ALLOWED", "sighting"]]);
  expect((await ask(feed("simulator"), "administrator", { start: "faults" })).status).toBe(400);
});
it("no other role can, and the attempt is on record", async () => {
  for (const role of ["call_taker", "dispatcher", "supervisor", "command_centre"]) expect((await ask(feed("simulator"), role, { start: "call" })).status).toBe(403);
  expect(await calls()).toBe(1);
  expect((await audited()).filter((a) => a.outcome === "DENIED")).toHaveLength(4);
});
it("a real 112 system is never asked, nor when nothing is connected", async () => {
  asked = 0;
  for (const f of [feed("real"), undefined]) {
    expect((await ask(f, "administrator")).body).toEqual({ available: false, speech: false });
    expect(await ask(f, "administrator", { start: "call" })).toMatchObject({ status: 404, body: { error: { code: "NO_DEMO" } } });
  }
  expect(asked).toBe(0);
});
it("is there only when the setting says simulator in so many words", () => {
  const demo = (mode: object) => loadConfig({ RAISE112_DATABASE_URL: "x", RAISE112_FEED_BASE_URL: "https://real112.example", RAISE112_FEED_KEY: "k", RAISE112_INTAKE_AREA: "ts.com_demo", ...mode } as NodeJS.ProcessEnv).intake!.demo;
  expect([demo({}), demo({ CONNECTOR_MODE_DIAL112: "" }), demo({ CONNECTOR_MODE_DIAL112: "real" }), demo({ CONNECTOR_MODE_DIAL112: "simulator" })]).toEqual([false, false, false, true]);
});
it("says so when the simulator does not answer", async () => {
  up = false;
  expect(await ask(feed("simulator"), "administrator", { start: "call" })).toMatchObject({ status: 503, body: { error: { code: "DEMO_NOT_STARTED" } } });
});
