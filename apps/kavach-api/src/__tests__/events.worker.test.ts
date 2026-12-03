// TS-FR009-INT-01 — the worker process (KAVACH_MODE=worker, ADR-K10) as kavach_worker: TC-009-04, 40, 41, 42, 43,
// 45, 46, 47; AT-FR009-01, -03, -16 (Kafka unavailable + consumer restart mid-stream).
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020";
import type { Kafka } from "kafkajs";
import { Pool } from "pg";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIR_TOPIC } from "@puda/api-integrations";
import { checkConnectorFromDb } from "../health/readiness";
import { createJobRegistry } from "../worker/job-registry";
import { startWorker } from "../worker";
import type { KavachConfig } from "../config";
import {
  assertInvariants,
  capture,
  freshSimDb,
  kafkaBrokers,
  kafkaContainer,
  kavachUrls,
  maxChangeSeq,
  q,
  readTopic,
  requireEventsEnv,
  resetKavach,
  resetTopics,
  simInsertFir,
  startFaultProxy,
  startSim,
  startWorkerProcess,
  testKafka,
  waitFor,
  workerEnv,
  type SimHandle,
  type WorkerProcess,
} from "./helpers/events";
import { REPO } from "./db-env";

let kafka: Kafka;
let sim: SimHandle;
let simDb: Awaited<ReturnType<typeof freshSimDb>>;
let proxy: Awaited<ReturnType<typeof startFaultProxy>>;
const group = `kavach-enrichment-w-${randomBytes(3).toString("hex")}`;
const W = kavachUrls;
const live: WorkerProcess[] = [];

const readySchema = (() => {
  const api = parse(readFileSync(path.join(REPO, "docs/spec/ap-kavach/contracts/api.openapi.yaml"), "utf8")) as { components: { schemas: Record<string, unknown> } };
  return new Ajv2020({ strict: false }).compile(api.components.schemas.ReadyResponse as object);
})();

async function consumed(firId: number) {
  return (await q<{ event_key: string }>(W().worker, "SELECT event_key FROM kavach.consumed_event WHERE event_key LIKE $1", [`${firId}:%`])).map((r) => r.event_key);
}
async function cursor(): Promise<bigint> {
  const r = await q<{ cursor_value: string }>(W().worker, "SELECT cursor_value FROM kavach.connector_cursor WHERE connector = 'cctns'");
  return r.length ? BigInt(r[0].cursor_value) : -1n;
}
async function http(port: number, p: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(10_000) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}
async function spawnWorker(extra: Record<string, string> = {}, entry?: string): Promise<WorkerProcess> {
  const w = await startWorkerProcess(workerEnv({ ...sim, baseUrl: proxy.baseUrl }, group, extra), entry);
  live.push(w);
  return w;
}
async function kill(w: WorkerProcess, signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
  w.child.kill(signal);
  await w.exited;
}
async function readyUp(w: WorkerProcess): Promise<Record<string, unknown>> {
  return waitFor(async () => {
    const r = await http(w.port, "/ready");
    const c = r.body.checks as Record<string, string>;
    return r.status === 200 && c?.db === "up" && c?.kafka === "up" && c?.cctns_connector === "up" ? r.body : null;
  }, 60_000, "worker /ready all up", 500);
}

beforeAll(async () => {
  requireEventsEnv();
  kafka = testKafka();
  await resetTopics(kafka);
  await resetKavach();
  simDb = await freshSimDb("worker");
  sim = await startSim(simDb.api);
  proxy = await startFaultProxy(sim.baseUrl);
  await q(W().worker, "INSERT INTO kavach.connector_cursor (connector, mode, cursor_value) VALUES ('cctns', 'simulator', $1)", [(await maxChangeSeq(simDb.api)).toString()]);
}, 240_000);

afterAll(async () => {
  for (const w of live) if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill("SIGKILL");
  await proxy?.close();
  await sim?.close();
});

describe("TS-FR009-INT-01 worker process", () => {
  it("TC-009-04 / AT-FR009-01 (real): CONNECTOR_MODE_CCTNS=real → exit 1 CONNECTOR_NOT_CONFIGURED, no request to the simulator, no event", async () => {
    const hitsBefore = proxy.hits.length;
    const w = await spawnWorker({ CONNECTOR_MODE_CCTNS: "real" });
    const code = await w.exited;
    expect(code).toBe(1);
    expect(w.err()).toContain("CONNECTOR_MODE_CCTNS=real is not available");
    expect(w.err()).toContain("CONNECTOR_NOT_CONFIGURED");
    expect(w.err() + w.out()).not.toContain(sim.clientSecret);
    expect(proxy.hits.length).toBe(hitsBefore);
    expect((await readTopic(kafka, FIR_TOPIC)).length).toBe(0);
  }, 60_000);

  it("AT-FR009-01 (simulator) / TC-009-42 / AT-FR009-03: same build in simulator mode polls the simulator; /health and /ready (ReadyResponse); only the connector produces", async () => {
    const w = await spawnWorker();
    const body = await readyUp(w);
    expect(readySchema(body)).toBe(true);
    expect(body).toEqual({ status: "ok", checks: { db: "up", kafka: "up", cctns_connector: "up" } });
    expect(await http(w.port, "/health")).toEqual({ status: 200, body: { status: "ok" } });
    expect(proxy.hits.some((h) => h.path.startsWith("/changes"))).toBe(true);
    expect(w.out()).toMatch(/"mode":"simulator"/);
    const f = await simInsertFir(simDb.api);
    await waitFor(async () => (await consumed(f.firId)).length === 1, 30_000, "stored by the worker process");
    const msgs = await readTopic(kafka, FIR_TOPIC);
    expect(msgs.length).toBeGreaterThan(0);
    expect(msgs.every((m) => m.headers.producer === "cctns-connector" && JSON.parse(m.value).source.connector === "cctns")).toBe(true);
    await kill(w, "SIGTERM");
    expect(w.child.exitCode === 0 || w.child.signalCode === "SIGTERM").toBe(true);
  }, 120_000);

  it("TC-009-42: database unreachable → /ready 503 status down (the only 503)", async () => {
    const config: KavachConfig = {
      mode: "worker",
      nodeEnv: "test",
      port: 0,
      kavachDatabaseUrl: "postgres://kavach_worker:x@127.0.0.1:1/kavach",
      queryDatabaseUrl: "",
      queryStatementTimeoutMs: 10000,
      dictionaryTtlSeconds: 600,
      imagePolicy: "testing",
      platformTokenJwksCacheSeconds: 300,
    };
    const env = { ...workerEnv(sim, `g-dead-${randomBytes(3).toString("hex")}`), NODE_ENV: "test", DATABASE_SSL: "false", CONNECTOR_MODE_CCTNS: "simulator" };
    const h = await startWorker(config, { env, httpLogger: false });
    try {
      const r = await waitFor(async () => {
        const x = await http(h.port, "/ready");
        return x.status === 503 ? x : null;
      }, 20_000, "/ready 503");
      expect(r.body.status).toBe("down");
      expect((r.body.checks as Record<string, string>).db).toBe("down");
      expect(readySchema(r.body)).toBe(true);
    } finally {
      await h.close();
    }
  }, 60_000);

  it("TC-009-40: SIGKILL inside the store transaction → after restart the event is stored exactly once; the committed offset was never ahead of the stored rows", async () => {
    const hookWorker = path.join(REPO, "apps/kavach-api/src/__tests__/helpers/hook-worker.ts");
    const w = await spawnWorker({}, hookWorker);
    await waitFor(async () => (await http(w.port, "/health")).status === 200, 30_000, "hook worker up");
    await new Promise((r) => setTimeout(r, 3000));
    const f = await simInsertFir(simDb.api);
    const key = `${f.firId}:${f.version}`;
    await waitFor(async () => w.out().includes(`HOOK_ENTERED ${key}`), 30_000, "hook entered");
    await new Promise((r) => setTimeout(r, 2000));
    await kill(w);
    // nothing stored, offset not past the message
    expect(await consumed(f.firId)).toEqual([]);
    expect((await q(W().worker, "SELECT 1 FROM analytics.fir_event WHERE fir_id = $1", [f.firId])).length).toBe(0);
    const msg = (await readTopic(kafka, FIR_TOPIC)).find((m) => m.key === key);
    expect(msg).toBeDefined();
    const admin = kafka.admin();
    await admin.connect();
    const committed = (await admin.fetchOffsets({ groupId: group, topics: [FIR_TOPIC] }))[0].partitions.find((p) => p.partition === msg!.partition);
    expect(BigInt(committed!.offset)).toBeLessThanOrEqual(BigInt(msg!.offset));
    // restart with the real entry point
    const w2 = await spawnWorker();
    await waitFor(async () => (await consumed(f.firId)).length === 1, 90_000, "stored after restart", 500);
    expect(await consumed(f.firId)).toEqual([key]);
    expect((await q(W().worker, "SELECT 1 FROM analytics.fir_event WHERE fir_id = $1", [f.firId])).length).toBe(1);
    await waitFor(async () => {
      const c = (await admin.fetchOffsets({ groupId: group, topics: [FIR_TOPIC] }))[0].partitions.find((p) => p.partition === msg!.partition);
      return BigInt(c!.offset) > BigInt(msg!.offset);
    }, 30_000, "offset committed after the store");
    await admin.disconnect();
    await kill(w2, "SIGTERM");
  }, 180_000);

  it("TC-009-41 / AT-FR009-16: Kafka unavailable → /ready kafka down, cursor not advanced past unpublished changes; after recovery all FIRs stored exactly once (consumer restarted mid-stream once); no DLQ", async () => {
    const container = kafkaContainer();
    expect(container, "TC-009-41 needs the broker's container (KAFKA_BROKERS must be published by a local docker container)").toBeTruthy();
    let w = await spawnWorker();
    await readyUp(w);
    const c0 = await cursor();
    execFileSync("docker", ["pause", container as string]);
    let paused = true;
    try {
      await waitFor(async () => ((await http(w.port, "/ready")).body.checks as Record<string, string>).kafka === "down", 20_000, "/ready kafka down");
      const firs = [];
      for (let i = 0; i < 50; i++) firs.push(await simInsertFir(simDb.api)); // AT-FR009-16: 50 FIRs
      await new Promise((r) => setTimeout(r, 20_000));
      expect(await cursor()).toBe(c0); // nothing published → cursor not advanced
      execFileSync("docker", ["unpause", container as string]);
      paused = false;
      await waitFor(async () => ((await http(w.port, "/ready")).body.checks as Record<string, string>).kafka === "up", 60_000, "/ready kafka up");
      // restart the worker (consumer) once mid-stream: after the first FIR is stored
      await waitFor(async () => (await consumed(firs[0].firId)).length === 1, 180_000, "first FIR stored after recovery", 1000);
      await kill(w);
      w = await spawnWorker();
      for (const f of firs) await waitFor(async () => (await consumed(f.firId)).length === 1, 180_000, `FIR ${f.firId} stored`, 1000);
      const counts = await q<{ n: string }>(W().worker, "SELECT count(*) AS n FROM kavach.consumed_event WHERE event_key = ANY($1::text[])", [firs.map((f) => `${f.firId}:${f.version}`)]);
      expect(Number(counts[0].n)).toBe(50);
      expect(await cursor()).toBeGreaterThan(c0);
      expect((await readTopic(kafka, "cctns.fir.v1.dlq")).filter((m) => firs.some((f) => m.key === `${f.firId}:${f.version}`))).toEqual([]);
    } finally {
      if (paused) execFileSync("docker", ["unpause", container as string]);
      await kill(w, "SIGTERM");
    }
  }, 420_000);

  it("TC-009-43: api-mode connector check from the DB — fresh heartbeat up; 90 s old degraded; a dead letter degraded; no row down", async () => {
    const pool = new Pool({ connectionString: W().api, max: 1 });
    const wpool = new Pool({ connectionString: W().worker, max: 1 });
    try {
      await q(W().worker, "UPDATE kavach.connector_cursor SET updated_at = now() WHERE connector = 'cctns'");
      await q(W().worker, "DELETE FROM connector_dead_letter WHERE connector_name = 'cctns'");
      expect(await checkConnectorFromDb(wpool)).toBe("up");
      await q(W().admin, "UPDATE kavach.connector_cursor SET updated_at = now() - interval '90 seconds' WHERE connector = 'cctns'");
      expect(await checkConnectorFromDb(wpool)).toBe("degraded");
      await q(W().worker, "UPDATE kavach.connector_cursor SET updated_at = now() WHERE connector = 'cctns'");
      await q(W().worker, "INSERT INTO connector_dead_letter (external_id, source, connector_name, raw_data, error_message, failed_at) VALUES ('999999999999', 'cctns-changes', 'cctns', '{}', 'CCTNS_UNAVAILABLE: test', now())");
      expect(await checkConnectorFromDb(wpool)).toBe("degraded");
      await q(W().worker, "DELETE FROM connector_dead_letter WHERE connector_name = 'cctns'");
      const row = await q<{ cursor_value: string; mode: string }>(W().worker, "SELECT cursor_value, mode FROM kavach.connector_cursor WHERE connector = 'cctns'");
      await q(W().admin, "DELETE FROM kavach.connector_cursor WHERE connector = 'cctns'");
      expect(await checkConnectorFromDb(wpool)).toBe("down");
      await q(W().worker, "INSERT INTO kavach.connector_cursor (connector, mode, cursor_value) VALUES ('cctns', $1, $2)", [row[0].mode, row[0].cursor_value]);
    } finally {
      await pool.end();
      await wpool.end();
    }
  });

  it("TC-009-45: the same job in two registries (interval 500 ms, 5 s) runs once per tick window across both", async () => {
    const p1 = new Pool({ connectionString: W().worker, max: 2 });
    const p2 = new Pool({ connectionString: W().worker, max: 2 });
    const ac = new AbortController();
    let runs = 0;
    const job = { name: `tc045-${randomBytes(2).toString("hex")}`, intervalMs: 500, run: async () => void (runs++, await new Promise((r) => setTimeout(r, 100))) };
    const r1 = createJobRegistry({ pool: p1, log: capture().log, signal: ac.signal });
    const r2 = createJobRegistry({ pool: p2, log: capture().log, signal: ac.signal });
    r1.register({ ...job });
    r2.register({ ...job });
    r1.start();
    r2.start();
    await new Promise((r) => setTimeout(r, 5000));
    ac.abort();
    await Promise.all([r1.stop(), r2.stop()]);
    await Promise.all([p1.end(), p2.end()]);
    expect(runs).toBeGreaterThanOrEqual(9);
    expect(runs).toBeLessThanOrEqual(11);
    const s1 = r1.status()[job.name];
    const s2 = r2.status()[job.name];
    expect(s1.runs + s2.runs).toBe(runs);
    expect(s1.skipped + s2.skipped).toBeGreaterThanOrEqual(8);
  }, 30_000);

  it("TC-009-46: api mode starts no consumer, no connector polling, no jobs", async () => {
    const apiGroup = `g-api-${randomBytes(3).toString("hex")}`;
    const before = proxy.hits.length;
    const w = await startWorkerProcess({
      KAVACH_MODE: "api",
      KAVACH_DATABASE_URL: W().api,
      CCTNS_QUERY_DATABASE_URL: W().api,
      KAFKA_BROKERS: kafkaBrokers(),
      KAFKA_CONSUMER_GROUP: apiGroup,
      CCTNS_SIM_BASE_URL: proxy.baseUrl,
      CCTNS_SIM_CLIENT_ID: sim.clientId,
      CCTNS_SIM_CLIENT_SECRET: sim.clientSecret,
      // env-contract ENV-PII_ENCRYPTION_KEY: required by kavach-api in api mode since FR-006 / FR-015 WP-9 (P14); random per run
      PII_ENCRYPTION_KEY: randomBytes(32).toString("base64url"),
    });
    live.push(w);
    await waitFor(async () => /Server listening/.test(w.out() + w.err()), 30_000, "api mode listening");
    await new Promise((r) => setTimeout(r, 5000));
    const admin = kafka.admin();
    await admin.connect();
    const groups = await admin.describeGroups([apiGroup]);
    await admin.disconnect();
    expect(groups.groups[0].members).toHaveLength(0);
    expect(proxy.hits.length).toBe(before);
    expect(w.out() + w.err()).not.toMatch(/kavach worker started|kavach_worker_job|cctns connector active/);
    await kill(w, "SIGTERM");
  }, 60_000);

  it("TC-009-47: station scope loader — idempotent re-run (same count, loaded_at updated); a station without a DISTRICT ancestor → exit 1, nothing written", async () => {
    const run = (file: string) =>
      new Promise<{ code: number | null; out: string; err: string }>((resolve) =>
        execFile(
          process.execPath,
          ["--import", "tsx", path.join(REPO, "apps/kavach-api/scripts/load-station-scope.ts"), "--file", file],
          { cwd: path.join(REPO, "apps/kavach-api"), env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_SSL: "false", KAVACH_WORKER_DATABASE_URL: W().worker } },
          (error, stdout, stderr) => resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out: String(stdout), err: String(stderr) }),
        ),
      );
    const file = path.join(REPO, "apps/cctns-simulator/data/ap-hierarchy.json");
    const r1 = await run(file);
    expect(r1.code, r1.err).toBe(0);
    const s1 = await q<{ n: string; t: Date }>(W().worker, "SELECT count(*) AS n, max(loaded_at) AS t FROM kavach.station_scope");
    await new Promise((r) => setTimeout(r, 50));
    const r2 = await run(file);
    expect(r2.code, r2.err).toBe(0);
    const s2 = await q<{ n: string; t: Date }>(W().worker, "SELECT count(*) AS n, max(loaded_at) AS t FROM kavach.station_scope");
    expect(Number(s2[0].n)).toBe(Number(s1[0].n));
    expect(Number(s2[0].n)).toBe(901);
    expect(new Date(s2[0].t).getTime()).toBeGreaterThan(new Date(s1[0].t).getTime());
    expect(JSON.parse(r2.out.trim())).toMatchObject({ upserted: 901 });
    // defective file: one station re-parented to a node outside any district
    const doc = JSON.parse(readFileSync(file, "utf8")) as { nodes: Array<{ level: string; parent_code: string | null; cctns_ps_cd: string | null }> };
    const st = doc.nodes.find((n) => n.level === "POLICE_STATION") as { parent_code: string | null; cctns_ps_cd: string | null };
    st.parent_code = "AP";
    st.cctns_ps_cd = "99999999";
    const dir = mkdtempSync(path.join(tmpdir(), "p10-scope-"));
    const bad = path.join(dir, "bad-hierarchy.json");
    writeFileSync(bad, JSON.stringify(doc));
    try {
      const r3 = await run(bad);
      expect(r3.code).toBe(1);
      expect(r3.err).toMatch(/no DISTRICT ancestor/);
      const s3 = await q<{ n: string; t: Date }>(W().worker, "SELECT count(*) AS n, max(loaded_at) AS t FROM kavach.station_scope");
      expect(Number(s3[0].n)).toBe(901);
      expect(new Date(s3[0].t).getTime()).toBe(new Date(s2[0].t).getTime());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("SQL invariants 1-8 hold", async () => {
    await assertInvariants(simDb.api);
  });
});
