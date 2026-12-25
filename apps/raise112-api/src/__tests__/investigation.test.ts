// RAISE-112 P10: investigation pack, tasks, evidence and the questions at the end. Real Postgres; the sources answer over the real contract.
import { createHash } from "node:crypto";
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, mintTestAccessToken } from "@puda/api-core";
import { SOURCE_IDS, type SourceConfigs } from "@puda/api-integrations";
import { offset } from "../../../raise112-simulator/src/data";
import { RAISE_ROLES } from "../access";
import { buildRaiseApp } from "../app";
import { inTransaction } from "../db";
import { saveIncident } from "../incidents";
import { mediaTypeOf } from "../investigation/evidence";
import { QUESTIONS } from "../investigation/feedback";
import { makePacks, type PackContent } from "../investigation/pack";
import { tasksFrom } from "../investigation/tasks";
import { rescore } from "../risk/store";

const AREA = "ts.com_demo.zon_1";
const SCENE = { latitude: 17.44, longitude: 78.45 };
const DAY = 86_400_000;
let pool: pg.Pool;
let app: FastifyInstance;
let down: Set<string>;
const at = (m: number) => offset(SCENE, m, 90);
const rec = (id: string, data: object, ago = 0) => ({ id, recordTime: new Date(Date.now() - ago).toISOString(), confidence: 0.9, data });
const records = (): Record<string, unknown[]> => ({
  cctns: [rec("F1", { ...at(500), category: "chain_snatching", firNo: "1/2026", stationPath: AREA, precision: "exact", occurredAt: new Date(Date.now() - 5 * DAY).toISOString(), mo: ["two on a motorcycle"] }, 5 * DAY)],
  offenders: [rec("O1", { ...at(800), personRef: "P1", name: "Secret Name", categories: ["chain_snatching"], mo: ["two on a motorcycle"], vehicleTypes: ["motorcycle"], custody: "free", releasedOn: new Date(Date.now() - 5 * DAY).toISOString().slice(0, 10) })],
  cameras: [1, 2, 3, 4, 5].map((n) => rec(`C${n}`, { ...at(n * 50), name: `Cam ${n}`, working: n !== 1 })),
  vehicles: [rec("V1", { registration: "TS09XX4587", type: "motorcycle", colour: "black", linkedToCrime: true })],
});
const cfgs: SourceConfigs = Object.fromEntries(SOURCE_IDS.map((id) => [id, {
  baseUrl: "http://localhost", key: "k".repeat(40), mode: "simulator" as const, timeoutMs: 500,
  fetchImpl: (async () => (down.has(id) ? new Response("", { status: 503 }) : new Response(JSON.stringify({ source: id, records: records()[id] ?? [] })))) as typeof fetch,
}]));
const call = async (path: string, body: object, role: string, sub = `user-${role}`) => {
  const token = await mintTestAccessToken({ audience: "raise112", sub, username: `name-${sub}`, roles: [role], tenant: "telangana-police", nodes: [AREA] });
  const r = await app.inject({ method: "POST", url: `/api/v1/${path}`, headers: { authorization: `Bearer ${token}` }, payload: body });
  return { status: r.statusCode, headers: r.headers, raw: r.rawPayload, body: String(r.headers["content-type"]).includes("json") ? r.json() : null };
};
let refs = 0;
const FACTS = { weapon_used: "yes", offender_count: "2", vehicle_type: "motorcycle", vehicle_colour: "black", vehicle_number: "4587" };
const incident = async (o: { facts?: Record<string, string>; place?: object | null } = {}) => {
  const { incidentId } = await saveIncident(pool, { source: "112", sourceRef: `I-${++refs}`, sourceVersion: 1, areaPath: AREA, receivedAt: new Date(Date.now() - 60_000).toISOString(), data: o.place === null ? {} : { place: { text: "Demo Market", ...SCENE, accuracyM: 40, ...o.place } } }, async (c, id) => {
    await c.query("INSERT INTO raise112.incident_category (incident_id, source_version, category, origin) VALUES ($1, 1, 'chain_snatching', 'RULES')", [id]);
    for (const [name, value] of Object.entries(o.facts ?? FACTS)) await c.query("INSERT INTO raise112.incident_fact (incident_id, name, value, quote, origin) VALUES ($1, $2, $3, 'x', 'RULES')", [id, name, value]);
  });
  await inTransaction(pool, (c) => rescore(c, incidentId, "CALL"));
  return incidentId;
};
const make = async () => { while (await makePacks(pool, cfgs, null, 20)); };
const look = async (id: string, role = "supervisor", sub?: string) => (await call(`incidents/${id}/investigation`, {}, role, sub)).body;
const audits = async (id: string, action: string) => (await pool.query("SELECT detail, outcome FROM raise112.audit_event WHERE entity_id = $1 AND action = $2 ORDER BY position", [id, action])).rows;
type Task = { taskId: string; kind: string; state: string; detail: Record<string, unknown>; owner: { userId: string } | null; notes: { text: string }[]; dueAt: string; priority: string };

beforeAll(async () => {
  await ensureTestPlatformKey();
  process.env.RATE_LIMIT_MAX = process.env.RATE_LIMIT_MUTATION_MAX = "100000";
  pool = new pg.Pool({ connectionString: process.env.RAISE112_DATABASE_URL });
  app = await buildRaiseApp({ pool, sources: cfgs, logger: false });
});
afterAll(async () => { await app.close(); await pool.end(); });
beforeEach(() => void (down = new Set()));

describe("the pack", () => {
  it("is made by itself for a Red incident, once, and tells how many leads there are but no names (AC-PACK-1, AC-07-5)", async () => {
    const id = await incident();
    expect(await look(id)).toMatchObject({ pack: null, making: true });
    await make();
    const { pack, making, tasks } = await look(id);
    expect([making, pack.auto]).toEqual([false, true]);
    const c: PackContent = pack.content;
    expect(c.summary).toMatchObject({ category: "chain_snatching", methods: ["two on a motorcycle"], risk: { inUse: "RED" } });
    expect(c.similar!.items.map((x) => x.id)).toEqual(["F1"]);
    expect(c.leads).toEqual({ total: 1, released: 1, notice: "Investigative lead only. Human verification required." });
    expect([c.cameras!.total, c.vehicles!.vehicles.map((v) => v.registration)]).toEqual([5, ["TS09XX4587"]]);
    expect(c.missing).toEqual([{ part: "routes", source: null, why: "NO_MAP" }]);
    const stored = JSON.stringify((await pool.query("SELECT content FROM raise112.investigation_pack WHERE incident_id = $1", [id])).rows) + JSON.stringify(tasks);
    for (const x of ["Secret Name", "P1\""]) expect(stored).not.toContain(x);
    await inTransaction(pool, (db) => rescore(db, id, "FACT"));
    await make();
    expect((await pool.query("SELECT 1 FROM raise112.investigation_pack WHERE incident_id = $1", [id])).rowCount).toBe(1);
  });
  it("not for another colour, until an officer asks; a newer one replaces it on the screen and the old one is kept", async () => {
    const id = await incident({ facts: { vehicle_type: "motorcycle" } });
    await make();
    expect(await look(id)).toMatchObject({ pack: null, making: false });
    expect((await call(`incidents/${id}/pack`, {}, "supervisor")).status).toBe(202);
    expect((await call(`incidents/${id}/pack`, {}, "supervisor")).body.error.code).toBe("MAKING");
    await make();
    const first = (await look(id)).pack;
    expect(first.auto).toBe(false);
    await call(`incidents/${id}/pack`, {}, "supervisor");
    expect(await look(id)).toMatchObject({ making: true, pack: { packId: first.packId } });
    await make();
    expect((await look(id)).pack.packId).not.toBe(first.packId);
    expect((await pool.query("SELECT 1 FROM raise112.investigation_pack WHERE incident_id = $1", [id])).rowCount).toBe(2);
  });
  it("lists every source that did not answer, and what the call does not tell (AC-PACK-2)", async () => {
    down = new Set(["cctns", "calls112", "offenders", "cameras", "vehicles"]);
    const id = await incident();
    await make();
    const c: PackContent = (await look(id)).pack.content;
    expect([c.similar, c.leads, c.cameras, c.vehicles]).toEqual([null, null, null, null]);
    expect(c.missing.filter((m) => m.why === "SILENT").map((m) => m.source).sort()).toEqual(["calls112", "cameras", "cctns", "offenders", "vehicles"]);
    down = new Set();
    const bare = await incident({ place: null, facts: { weapon_used: "yes" } });
    await make();
    const b: PackContent = (await look(bare)).pack.content;
    expect(b.missing.map((m) => `${m.part} ${m.why}`).sort()).toEqual(["cameras NO_PLACE", "leads NO_PLACE", "routes NO_PLACE", "similar NO_PLACE", "vehicles NO_NUMBER"].map((x) => (x.startsWith("leads") ? "leads TOO_LITTLE" : x)).sort());
  });
  it("two servers make one pack once", async () => {
    const id = await incident();
    await Promise.all([makePacks(pool, cfgs, null), makePacks(pool, cfgs, null)]);
    expect(await audits(id, "PACK_MADE")).toHaveLength(1);
  });
  it("a server so slow that another took over does not save a second time", async () => {
    const id = await incident();
    const slow = Object.fromEntries(Object.entries(cfgs).map(([k, v]) => [k, { ...v, timeoutMs: 5000, fetchImpl: (async (...a: Parameters<typeof fetch>) => { await new Promise((ok) => setTimeout(ok, 600)); return v!.fetchImpl!(...a); }) as typeof fetch }])) as SourceConfigs;
    const first = makePacks(pool, slow, null, 20);
    const taken = async () => (await pool.query("SELECT attempts FROM raise112.investigation_pack WHERE incident_id = $1", [id])).rows[0].attempts > 0;
    while (!(await taken())) await new Promise((ok) => setTimeout(ok, 10));
    await pool.query("UPDATE raise112.investigation_pack SET make_at = clock_timestamp() WHERE incident_id = $1", [id]); // its time is over
    await makePacks(pool, cfgs, null, 20);
    expect(await audits(id, "PACK_MADE")).toHaveLength(1);
    await first;
    expect(await audits(id, "PACK_MADE")).toHaveLength(1);
  });
  it("only investigating officers on the incident and supervisors", async () => {
    const id = await incident();
    for (const r of RAISE_ROLES) {
      const got = await Promise.all([`incidents/${id}/investigation`, `incidents/${id}/pack`].map(async (p) => (await call(p, {}, r)).status));
      const area = ["call_taker", "dispatcher", "command_centre"].includes(r);
      expect([r, got]).toEqual([r, r === "supervisor" ? [200, 409] : area ? [403, 403] : [404, 404]]); // 409: one is being made
    }
    await make();
    const seen = async (role: string) => { const v = (await call(`incidents/${id}/view`, {}, role)).body; return [v.can.investigate, v.data.timeline.some((x: { kind: string }) => x.kind === "PACK")]; };
    expect([await seen("supervisor"), await seen("dispatcher")]).toEqual([[true, true], [false, false]]);
  });
});

describe("tasks", () => {
  const ready = async () => {
    const id = await incident();
    await pool.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) VALUES ($1, 'io-1', 'investigating_officer', 't')", [id]);
    await make();
    const tasks = async (): Promise<Task[]> => (await look(id)).tasks;
    const change = (t: Task, body: object, role = "supervisor", sub?: string) => call(`incidents/${id}/tasks/${t.taskId}`, { seen: t.state, ...body }, role, sub);
    return { id, tasks, change, one: async (kind: string) => (await tasks()).find((t) => t.kind === kind)! };
  };
  it("come from the pack, each with priority, deadline and status; none binds anyone yet (AC-TASK-1)", async () => {
    const { tasks } = await ready();
    const all = await tasks();
    expect(all.map((t) => t.kind).sort()).toEqual(["ANPR", "CAMERA", "CAMERA", "CAMERA", "DESCRIPTION", "NEIGHBOURS", "RELEASED", "VEHICLE"]);
    expect(all.filter((t) => t.kind === "CAMERA").map((t) => t.detail.name)).not.toContain("Cam 1"); // it does not work
    for (const t of all) expect([t.state, t.owner, Date.parse(t.dueAt) > Date.now(), ["HIGH", "MEDIUM"].includes(t.priority)]).toEqual(["SUGGESTED", null, true, true]);
  });
  it("accept names the officer responsible; then notes, done, and open again; all on the timeline and on record", async () => {
    const { id, one, change } = await ready();
    expect((await change(await one("ANPR"), { action: "ACCEPT", ownerId: "stranger" })).body.error.code).toBe("OWNER_UNKNOWN");
    expect((await change(await one("ANPR"), { action: "ACCEPT", dueAt: "2020-01-01T00:00:00Z" })).body.error.code).toBe("DUE_INVALID");
    const before = await one("ANPR");
    expect((await change(before, { action: "ACCEPT", ownerId: "io-1", priority: "LOW" })).status).toBe(200);
    expect(await one("ANPR")).toMatchObject({ state: "ACCEPTED", owner: { userId: "io-1" }, priority: "LOW" });
    expect((await change(before, { action: "REJECT" })).body.error.code).toBe("TASK_CHANGED"); // decided on an old screen
    expect((await change(await one("ANPR"), { action: "NOTE" })).body.error.code).toBe("NOTE_NEEDED");
    expect((await change(await one("ANPR"), { action: "NOTE", note: "Asked the control room" }, "investigating_officer", "io-1")).status).toBe(200);
    expect((await change(await one("ANPR"), { action: "DONE" }, "investigating_officer", "io-1")).status).toBe(200);
    expect(await one("ANPR")).toMatchObject({ state: "DONE", notes: [{ text: "Asked the control room" }] });
    expect((await change(await one("ANPR"), { action: "REOPEN" })).status).toBe(200);
    expect((await change(await one("CAMERA"), { action: "DONE" })).body.error.code).toBe("TASK_CHANGED"); // nobody accepted it
    expect((await audits(id, "TASK_ACCEPT"))[0].detail).toMatchObject({ owner: "io-1", before: "SUGGESTED" });
    expect(JSON.stringify(await audits(id, "TASK_NOTE"))).not.toContain("control room");
  });
  it("a rejected suggestion does not come back with the next pack", async () => {
    const { id, one, change, tasks } = await ready();
    await change(await one("NEIGHBOURS"), { action: "REJECT", note: "Done by phone" });
    const n = (await tasks()).length;
    await call(`incidents/${id}/pack`, {}, "supervisor");
    await make();
    expect([(await tasks()).length, (await one("NEIGHBOURS")).state]).toEqual([n, "REJECTED"]);
  });
  it("many vehicles that fit are no tasks, unless linked to a crime; a task of another incident is not found", async () => {
    const cars = (n: number, linked: number) => Array.from({ length: n }, (_, i) => ({ registration: `R${i}`, linkedToCrime: i < linked }));
    const p = (vehicles: object[]) => ({ summary: { facts: [] }, vehicles: { vehicles } }) as unknown as PackContent;
    expect([cars(3, 0), cars(9, 0), cars(9, 2), cars(9, 9)].map((v) => tasksFrom(p(v)).filter((t) => t.kind === "VEHICLE").length)).toEqual([3, 0, 2, 3]);
    const cams = [false, true, true, true, true].map((working, n) => ({ id: `C${n}`, name: `Cam ${n}`, distanceM: 50, working }));
    expect(tasksFrom({ summary: { facts: [] }, cameras: { listed: cams, footage: {} } } as unknown as PackContent).filter((t) => t.kind === "CAMERA").map((t) => t.subject)).toEqual(["C1", "C2", "C3"]); // C0 does not work
    const [a, b] = [await ready(), await ready()];
    const t = await a.one("ANPR");
    expect((await call(`incidents/${b.id}/tasks/${t.taskId}`, { action: "REJECT", seen: "SUGGESTED" }, "supervisor")).status).toBe(404);
  });
});

describe("evidence", () => {
  const PNG = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.from("made up")]);
  const add = (id: string, b: Buffer | string, x: object = {}) => call(`incidents/${id}/evidence`, { name: "scene.png", base64: typeof b === "string" ? b : b.toString("base64"), ...x }, "supervisor");
  it("is kept as it came, with its checksum; every opening is on record and it is never shown as a page", async () => {
    const id = await incident();
    const { status, body } = await add(id, PNG);
    expect(status).toBe(201);
    expect((await look(id)).evidence).toMatchObject([{ name: "scene.png", mediaType: "image/png", sizeBytes: PNG.length, sha256: createHash("sha256").update(PNG).digest("hex") }]);
    const got = await call(`incidents/${id}/evidence/${body.evidenceId}/open`, {}, "supervisor");
    expect([got.raw.equals(PNG), got.headers["content-disposition"], got.headers["x-content-type-options"]]).toEqual([true, "attachment", "nosniff"]);
    expect((await audits(id, "EVIDENCE_OPENED"))).toHaveLength(1);
    expect(JSON.stringify(await audits(id, "EVIDENCE_ADDED"))).not.toContain("scene.png");
    expect((await call(`incidents/${await incident()}/evidence/${body.evidenceId}/open`, {}, "supervisor")).status).toBe(404);
  });
  it("refuses what is broken, of another kind, or there already; the name does not decide the kind", async () => {
    const id = await incident();
    const code = async (r: ReturnType<typeof add>) => (await r).body.error?.code;
    expect(await code(add(id, Buffer.from("<html><script>1</script>")))).toBe("FILE_TYPE");
    expect(await code(add(id, "abc!"))).toBe("FILE_INVALID");
    expect((await add(id, PNG)).status).toBe(201);
    expect(await code(add(id, PNG, { name: "other.png" }))).toBe("FILE_KNOWN");
    expect(await code(add(id, Buffer.concat([PNG, Buffer.from("2")]), { taskId: "00000000-0000-4000-8000-000000000009" }))).toBe("TASK_UNKNOWN");
    const big = Buffer.concat([PNG, Buffer.alloc(7 * 1024 * 1024)]);
    expect([400, 413]).toContain((await add(id, big)).status);
    expect([mediaTypeOf(Buffer.from("%PDF-1.7")), mediaTypeOf(Buffer.from("\0\0\0\x18ftypisom", "latin1")), mediaTypeOf(Buffer.from("\xff\xd8\xff\xe0", "latin1"))]).toEqual(["application/pdf", "video/mp4", "image/jpeg"]);
  });
});

describe("closing", () => {
  const answers = Object.fromEntries(QUESTIONS.map((q) => [q, q === "drone" ? "NOT_USED" : "YES"]));
  it("asks all seven questions, waits for accepted tasks, and then nothing more is changed (AC-FB-1)", async () => {
    const id = await incident();
    await make();
    const rules = async () => (await pool.query("SELECT count(*) AS n, max(version) AS v FROM raise112.score_rule_version")).rows[0];
    const before = await rules();
    expect(QUESTIONS).toHaveLength(7);
    const { drone: _d, ...six } = answers;
    expect((await call(`incidents/${id}/close`, { answers: six }, "supervisor")).status).toBe(400);
    const t = (await look(id)).tasks[0];
    const change = (body: object) => call(`incidents/${id}/tasks/${t.taskId}`, body, "supervisor");
    await change({ action: "ACCEPT", seen: "SUGGESTED" });
    expect((await call(`incidents/${id}/close`, { answers }, "supervisor")).body.error.code).toBe("TASKS_OPEN");
    await change({ action: "DONE", seen: "ACCEPTED" });
    expect((await call(`incidents/${id}/close`, { answers: { ...answers, score: "NO" }, note: "Too high" }, "supervisor")).status).toBe(200);
    expect((await look(id)).closed).toMatchObject({ role: "supervisor", note: "Too high", answers: { score: "NO", drone: "NOT_USED" } });
    for (const [p, b] of [["close", { answers }], ["pack", {}], [`tasks/${t.taskId}`, { action: "REOPEN", seen: "DONE" }], ["evidence", { name: "x", base64: "AAAA" }]] as const) expect([p, (await call(`incidents/${id}/${p}`, b, "supervisor")).body.error.code]).toEqual([p, "CLOSED"]);
    expect(await rules()).toEqual(before);
    expect((await call(`incidents/${id}/close`, { answers }, "dispatcher")).status).toBe(403);
  });
});
