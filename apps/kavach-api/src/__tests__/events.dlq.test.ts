// TS-FR009-INT-01 — retries, dead letters and replay (AC-009-4; SM-EVENT-PROCESSING T-EV-05..08):
// TC-009-33, 36, 37; AT-FR009-13. ADR-006 D-P4-2: the DLQ holds the original envelope with headers error / attempts /
// consumer (api-core consumer base); replay re-publishes it keyed by fir_id.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Kafka } from "kafkajs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { consumerLag } from "../health/readiness";
import {
  assertInvariants,
  freshSimDb,
  kafkaBrokers,
  kavachUrls,
  pickStation,
  q,
  readTopic,
  requireEventsEnv,
  resetKavach,
  resetTopics,
  simInsertFir,
  startFaultProxy,
  startPipeline,
  startSim,
  testKafka,
  waitFor,
  FIR_DLQ_TOPIC,
  type Pipeline,
  type SimHandle,
} from "./helpers/events";
import { REPO } from "./db-env";

let kafka: Kafka;
let sim: SimHandle;
let simDb: Awaited<ReturnType<typeof freshSimDb>>;
let proxy: Awaited<ReturnType<typeof startFaultProxy>>;
let pipe: Pipeline;
const group = `kavach-enrichment-dlq-${randomBytes(3).toString("hex")}`;
const W = kavachUrls;

async function consumed(firId: number) {
  return (await q<{ event_key: string }>(W().worker, "SELECT event_key FROM kavach.event_consumed WHERE consumer = 'kavach-fir' AND event_key LIKE $1", [`${firId}:%`])).map(
    (r) => r.event_key,
  );
}
async function dlqFor(eventKey: string) {
  return (await readTopic(kafka, FIR_DLQ_TOPIC)).filter((m) => {
    try {
      return (JSON.parse(m.value) as { event_key?: string }).event_key === eventKey;
    } catch {
      return false;
    }
  });
}
async function lagZero(): Promise<boolean> {
  const pool = new Pool({ connectionString: W().worker, max: 1 });
  try {
    return (await consumerLag(kafka, pool, group)).lagMessages === 0;
  } finally {
    await pool.end();
  }
}
function replay(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", path.join(REPO, "apps/kavach-api/scripts/replay-dlq.ts"), ...args],
      {
        cwd: path.join(REPO, "apps/kavach-api"),
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_SSL: "false", KAVACH_WORKER_DATABASE_URL: W().worker, KAFKA_BROKERS: kafkaBrokers() },
        timeout: 120_000,
      },
      (error, stdout, stderr) => resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out: String(stdout), err: String(stderr) }),
    );
  });
}

beforeAll(async () => {
  requireEventsEnv();
  kafka = testKafka();
  await resetTopics(kafka);
  await resetKavach();
  simDb = await freshSimDb("dlq");
  sim = await startSim(simDb.api);
  proxy = await startFaultProxy(sim.baseUrl);
  pipe = await startPipeline({ kafka, sim: { ...sim, baseUrl: proxy.baseUrl }, simApiUrl: simDb.api, groupId: group });
}, 240_000);

afterAll(async () => {
  await pipe?.stop();
  await proxy?.close();
  await sim?.close();
});

describe("TS-FR009-INT-01 retries, DLQ and replay", () => {
  it("TC-009-33: fetched version behind the event (replica lag) → 5 attempts, then DLQ EVENT_ENRICHMENT_FAILED / VERSION_BEHIND; offset committed", async () => {
    const c = await (await import("./helpers/events")).simOpenTxn(simDb.api);
    const f = await simInsertFir(simDb.api, {}, c);
    proxy.setRule((r) => (r.path === `/firs/${f.firId}` ? "transform-stale" : null));
    await c.query("COMMIT");
    await c.end();
    const key = `${f.firId}:${f.version}`;
    const recs = await waitFor(async () => {
      const r = await dlqFor(key);
      return r.length ? r : null;
    }, 60_000, "DLQ record", 1000);
    expect(recs[0].key).toBe(String(f.firId));
    expect(recs[0].headers).toMatchObject({ consumer: "kavach-fir", attempts: "5" });
    expect(recs[0].headers.error).toMatch(/^EVENT_ENRICHMENT_FAILED: VERSION_BEHIND/);
    expect(proxy.hits.filter((h) => h.path === `/firs/${f.firId}`)).toHaveLength(5);
    expect(await consumed(f.firId)).toEqual([]);
    await waitFor(lagZero, 30_000, "offset committed past the dead-lettered message");
    proxy.setRule(null);
  }, 120_000);

  it("TC-009-37: simulator 503 on the FIR detail for ~3 s → retries succeed, no DLQ", async () => {
    let until = 0;
    const c = await (await import("./helpers/events")).simOpenTxn(simDb.api);
    const f = await simInsertFir(simDb.api, {}, c);
    proxy.setRule((r) => (r.path === `/firs/${f.firId}` && Date.now() < until ? { status: 503, body: { error: "CCTNS_UNAVAILABLE", message: "x" }, headers: { "Retry-After": "1" } } : null));
    until = Date.now() + 3000;
    await c.query("COMMIT");
    await c.end();
    await waitFor(async () => (await consumed(f.firId)).length === 1, 60_000, "stored after retries", 500);
    expect(proxy.hits.filter((h) => h.path === `/firs/${f.firId}` && h.status === 503).length).toBeGreaterThanOrEqual(1);
    expect(await dlqFor(`${f.firId}:${f.version}`)).toEqual([]);
    proxy.setRule(null);
  }, 120_000);

  it("TC-009-36 / AT-FR009-13 / T-EV-08: unmapped station → DLQ STATION_NOT_MAPPED; reload hierarchy; replay → stored once with an audit row; replay again adds nothing", async () => {
    const st = await pickStation(simDb.api, true, 11);
    await q(W().admin, "DELETE FROM kavach.station_scope WHERE ps_cd = $1", [st.ps_cd]); // superuser, throwaway DB
    const f = await simInsertFir(simDb.api, { station: st });
    const key = `${f.firId}:${f.version}`;
    const recs = await waitFor(async () => {
      const r = await dlqFor(key);
      return r.length ? r : null;
    }, 60_000, "DLQ record", 1000);
    expect(recs[0].headers).toMatchObject({ consumer: "kavach-fir", attempts: "1" });
    expect(recs[0].headers.error).toMatch(/^EVENT_ENRICHMENT_FAILED: STATION_NOT_MAPPED/);
    expect(await consumed(f.firId)).toEqual([]);

    // operator fixes the cause (loads the hierarchy) and replays
    const { loadStationScope } = await import("../../scripts/load-station-scope");
    const { readFileSync } = await import("node:fs");
    const pool = new Pool({ connectionString: W().worker, max: 1 });
    await loadStationScope(pool, readFileSync(path.join(REPO, "apps/cctns-simulator/data/ap-hierarchy.json"), "utf8"));
    await pool.end();

    const dry = await replay(["--actor", "admin", "--key", key, "--dry-run"]);
    expect(dry.code, dry.err).toBe(0);
    expect(JSON.parse(dry.out.trim().split("\n").pop() as string)).toMatchObject({ dry_run: true, would_replay: 1 });
    expect(await consumed(f.firId)).toEqual([]);

    const r1 = await replay(["--actor", "admin", "--key", key]);
    expect(r1.code, r1.err).toBe(0);
    expect(JSON.parse(r1.out.trim().split("\n").pop() as string)).toMatchObject({ replayed: 1, skipped: 0 });
    await waitFor(async () => (await consumed(f.firId)).length === 1, 30_000, "stored after replay");
    expect((await q(W().worker, "SELECT 1 FROM analytics.fir_event WHERE fir_id = $1", [f.firId])).length).toBe(1);
    const audit = await q<{ actor_user_id: string; resource: string; outcome: string; detail: { replayed: number; filters: { key: string } } }>(
      W().worker,
      "SELECT actor_user_id, resource, outcome, detail FROM kavach.audit_event WHERE action = 'dlq.replay' ORDER BY audit_id",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: "admin", resource: "kafka:cctns.fir.v1.dlq", outcome: "ALLOWED", detail: { replayed: 1, filters: { key } } });

    const r2 = await replay(["--actor", "admin", "--key", key]);
    expect(r2.code, r2.err).toBe(0);
    await waitFor(async () => pipe.logs.some((l) => l.fields?.metric === "kavach_fir_events_duplicate_total" && l.fields?.event_key === key), 30_000, "second replay de-duplicated");
    expect((await q(W().worker, "SELECT 1 FROM analytics.fir_event WHERE fir_id = $1", [f.firId])).length).toBe(1);
    expect(await consumed(f.firId)).toEqual([key]);
    expect((await q(W().worker, "SELECT 1 FROM kavach.audit_event WHERE action = 'dlq.replay'")).length).toBe(2);
  }, 180_000);

  it("SQL invariants 1-8 hold", async () => {
    await assertInvariants(simDb.api);
  });
});
