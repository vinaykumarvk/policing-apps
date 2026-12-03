// TS-FR009-INT-01 — CCTNS connector side on real Kafka + kavach DB (kavach_worker) + simulator:
// TC-009-17 (health), 18, 19, 22, 23, 48, 49, 50; AT-FR009-07, -08, -14, -17, -18 (DATA_MODEL F-010, F-011).
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Kafka } from "kafkajs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CctnsConnector, createCursorPoller, createDeadLetterQueue, createIdempotentProducer, createRetryHandler } from "@puda/api-integrations";
import { checkConnectorFromDb, checkConnectorInProcess } from "../health/readiness";
import {
  assertInvariants,
  capture,
  freshSimDb,
  kavachUrls,
  maxChangeSeq,
  q,
  readTopicKeys,
  requireEventsEnv,
  resetKavach,
  resetTopics,
  simInsertFir,
  simOpenTxn,
  simUpdateFir,
  startFaultProxy,
  startPipeline,
  startSim,
  testKafka,
  waitFor,
  type Pipeline,
  type SimHandle,
} from "./helpers/events";
import { REPO } from "./db-env";

let kafka: Kafka;
let sim: SimHandle;
let simDb: Awaited<ReturnType<typeof freshSimDb>>;
let proxy: Awaited<ReturnType<typeof startFaultProxy>>;
let pipe: Pipeline | null = null;
const W = kavachUrls;
const unavailable = { status: 503, body: { error: "CCTNS_UNAVAILABLE", message: "test outage" }, headers: { "Retry-After": "1" } };

async function topicKeysFor(firId: number): Promise<string[]> {
  return (await readTopicKeys(kafka)).filter((k) => k.startsWith(`${firId}:`));
}
async function cursor(): Promise<bigint> {
  const r = await q<{ cursor_value: string }>(W().worker, "SELECT cursor_value FROM kavach.connector_cursor WHERE connector = 'cctns'");
  return r.length ? BigInt(r[0].cursor_value) : -1n;
}
/** start at the current end of the feed (R-1 step 1 style), so each test sees only its own changes */
async function seedCursorAtEnd(): Promise<void> {
  const max = await maxChangeSeq(simDb.api);
  await q(
    W().worker,
    "INSERT INTO kavach.connector_cursor (connector, mode, cursor_value) VALUES ('cctns', 'simulator', $1) ON CONFLICT (connector) DO UPDATE SET cursor_value = EXCLUDED.cursor_value, mode = 'simulator'",
    [max.toString()],
  );
}

beforeAll(async () => {
  requireEventsEnv();
  kafka = testKafka();
  await resetTopics(kafka);
  await resetKavach();
  simDb = await freshSimDb("connector");
  sim = await startSim(simDb.api);
  proxy = await startFaultProxy(sim.baseUrl);
  await seedCursorAtEnd();
}, 240_000);

afterAll(async () => {
  await pipe?.stop();
  await proxy?.close();
  await sim?.close();
});

describe("TS-FR009-INT-01 connector (SM-CONNECTOR-CURSOR) against the simulator", () => {
  it("AT-FR009-08: 10 inserts + 3 updates through the write path → 13 outbox rows with matching FIR id and version", async () => {
    const start = await maxChangeSeq(simDb.api);
    const firs = [];
    for (let i = 0; i < 10; i++) firs.push(await simInsertFir(simDb.api));
    const ups = [];
    for (const f of firs.slice(0, 3)) ups.push({ firId: f.firId, version: await simUpdateFir(simDb.api, f.firId) });
    const rows = await q<{ fir_id: string; record_version: number }>(simDb.api, "SELECT fir_id, record_version FROM cctns_outbox.fir_change WHERE change_seq > $1 ORDER BY change_seq", [start.toString()]);
    expect(rows).toHaveLength(13);
    const expected = [...firs.map((f) => `${f.firId}:${f.version}`), ...ups.map((u) => `${u.firId}:${u.version}`)];
    expect(rows.map((r) => `${r.fir_id}:${r.record_version}`)).toEqual(expected);
  });

  it("AT-FR009-14 (first half) / FX-009-03: 2 × 503 then success → retried with increasing delay, delivered once", async () => {
    let failures = 0;
    proxy.setRule((r) => (r.path.startsWith("/changes") && failures < 2 ? (failures++, unavailable) : null));
    pipe = await startPipeline({ kafka, sim: { ...sim, baseUrl: proxy.baseUrl }, groupId: `g-${randomBytes(3).toString("hex")}`, consumer: false, intervalMs: 1000 });
    const f = await simInsertFir(simDb.api);
    await waitFor(async () => (await topicKeysFor(f.firId)).length === 1, 30_000, "published");
    const retries = pipe.logs.filter((l) => l.message === "cctns connector retry").map((l) => Number(l.fields?.delay_ms));
    expect(retries.length).toBeGreaterThanOrEqual(2);
    expect(retries[1]).toBeGreaterThan(retries[0] - 600); // exponential (with jitter): 1-1.5 s, then 2-3 s
    expect(retries[0]).toBeGreaterThanOrEqual(1000);
    expect(retries[1]).toBeGreaterThanOrEqual(2000);
    expect((await q(W().worker, "SELECT 1 FROM connector_dead_letter WHERE connector_name = 'cctns'")).length).toBe(0);
    await new Promise((r) => setTimeout(r, 2500));
    expect(await topicKeysFor(f.firId)).toEqual([`${f.firId}:${f.version}`]);
    proxy.setRule(null);
  }, 60_000);

  it("TC-009-17/18/19, AT-FR009-14, -17, -18 (first half): outage → dead letter + DEGRADED; repeat failure upserts (retry_count 1); recovery auto-resolves and publishes the range once", async () => {
    expect(pipe).not.toBeNull();
    const p = pipe as Pipeline;
    await waitFor(async () => p.poller.status().state === "IDLE", 10_000, "idle");
    const before = await cursor();
    proxy.setRule((r) => (r.path.startsWith("/changes") ? unavailable : null));
    const during = [await simInsertFir(simDb.api), await simInsertFir(simDb.api)];
    // first failed cycle: 4 attempts, then T-CC-08
    await waitFor(async () => p.poller.status().state === "DEGRADED", 40_000, "DEGRADED");
    const dl1 = await q<{ external_id: string; source: string; retry_count: number; error_message: string }>(
      W().worker,
      "SELECT external_id, source, retry_count, error_message FROM connector_dead_letter WHERE connector_name = 'cctns'",
    );
    expect(dl1).toHaveLength(1);
    const after = before > 1000n ? before - 1000n : 0n;
    expect(dl1[0]).toMatchObject({ source: "cctns-changes", external_id: String(after + 1n), retry_count: 0 });
    expect(dl1[0].error_message).toMatch(/^CCTNS_UNAVAILABLE/);
    expect(p.logs.some((l) => l.message === "CONNECTOR_DEAD_LETTERED")).toBe(true);
    expect(checkConnectorInProcess(p.poller.status())).toBe("degraded"); // TC-009-17 health
    expect(await checkConnectorFromDb(new Pool({ connectionString: W().worker, max: 1 }))).toBe("degraded");
    expect(await cursor()).toBe(before); // cursor not advanced
    // second cycle ≥ 30 s later (T-CC-09) fails again → same row, retry_count 1 (FX-009-05)
    await waitFor(
      async () => {
        const r = await q<{ retry_count: number }>(W().worker, "SELECT retry_count FROM connector_dead_letter WHERE connector_name = 'cctns'");
        return r.length === 1 && r[0].retry_count === 1;
      },
      80_000,
      "retry_count 1",
      1000,
    );
    // end of outage: the next successful cycle deletes the dead letter and publishes the backlog exactly once
    proxy.setRule(null);
    await waitFor(async () => (await q(W().worker, "SELECT 1 FROM connector_dead_letter WHERE connector_name = 'cctns'")).length === 0, 60_000, "dead letter resolved", 1000);
    for (const f of during) expect(await topicKeysFor(f.firId)).toEqual([`${f.firId}:${f.version}`]);
    expect(p.poller.status().state).toBe("IDLE");
    expect(checkConnectorInProcess(p.poller.status())).toBe("up");
    expect(await cursor()).toBeGreaterThan(before);
  }, 200_000);

  it("TC-009-48 / AT-FR009-07: rolled-back FIR → no outbox row, no event; the committed one → exactly one event", async () => {
    const c = await simOpenTxn(simDb.api);
    const rb = await simInsertFir(simDb.api, {}, c);
    await c.query("ROLLBACK");
    await c.end();
    const ok = await simInsertFir(simDb.api);
    expect((await q(simDb.api, "SELECT 1 FROM cctns_outbox.fir_change WHERE fir_id = $1", [rb.firId])).length).toBe(0);
    await waitFor(async () => (await topicKeysFor(ok.firId)).length === 1, 30_000, "committed FIR published");
    await new Promise((r) => setTimeout(r, 3000)); // ≥ 3 poll intervals
    expect(await topicKeysFor(rb.firId)).toEqual([]);
    expect(await topicKeysFor(ok.firId)).toEqual([`${ok.firId}:${ok.version}`]);
  }, 60_000);

  it("TC-009-49 / F-010: a late-committing lower change_seq is never skipped (FR-003 lock 7300201 + watermark)", async () => {
    const b = await simOpenTxn(simDb.api);
    const fb = await simInsertFir(simDb.api, {}, b); // B holds the outbox lock until it commits
    const a = await simOpenTxn(simDb.api);
    const fa = simInsertFir(simDb.api, {}, a); // blocks on pg_advisory_xact_lock(7300201)
    const cursorBefore = await cursor();
    await new Promise((r) => setTimeout(r, 3500)); // 3 poll intervals
    const feed = await (async () => {
      const conn = new CctnsConnector({ baseUrl: sim.baseUrl, clientId: sim.clientId, clientSecret: sim.clientSecret, mode: "simulator" });
      return conn.listChanges(cursorBefore > 1000n ? cursorBefore - 1000n : 0n, 1000);
    })();
    expect(feed.items.some((i) => i.fir_id === fb.firId)).toBe(false);
    expect(await cursor()).toBe(cursorBefore);
    await b.query("COMMIT");
    const ra = await fa;
    await a.query("COMMIT");
    await b.end();
    await a.end();
    await waitFor(async () => (await topicKeysFor(fb.firId)).length === 1 && (await topicKeysFor(ra.firId)).length === 1, 30_000, "both published");
    const seqs = await q<{ fir_id: string; change_seq: string }>(simDb.api, "SELECT fir_id, change_seq FROM cctns_outbox.fir_change WHERE fir_id = ANY($1::bigint[])", [[fb.firId, ra.firId]]);
    const sb = BigInt(seqs.find((s) => Number(s.fir_id) === fb.firId)!.change_seq);
    const sa = BigInt(seqs.find((s) => Number(s.fir_id) === ra.firId)!.change_seq);
    expect(sb < sa).toBe(true);
  }, 60_000);

  it("TC-009-50 / F-011: a child-table write (t_arrest) emits a new version and a new event key", async () => {
    const f = await simInsertFir(simDb.api, { accused: [{ gender: "M", age: 40 }] });
    await waitFor(async () => (await topicKeysFor(f.firId)).length === 1, 30_000, "v1 published");
    const person = await q<{ person_id: string }>(simDb.api, "SELECT person_id FROM cctns.t_fir_person WHERE fir_id = $1 AND role_cd = 'ACC'", [f.firId]);
    await q(simDb.api, "INSERT INTO cctns.t_arrest (fir_id, person_id, arrest_type_cd, arrest_dt, ps_cd) VALUES ($1, $2, 'ARR', now() AT TIME ZONE 'Asia/Kolkata', $3)", [f.firId, person[0].person_id, f.psCd]);
    const v = await q<{ record_version: number }>(simDb.api, "SELECT record_version FROM cctns.t_fir_registration WHERE fir_id = $1", [f.firId]);
    expect(v[0].record_version).toBe(f.version + 1);
    await waitFor(async () => (await topicKeysFor(f.firId)).includes(`${f.firId}:${f.version + 1}`), 30_000, "v2 published");
  }, 60_000);

  it("TC-009-22 / AT-FR009-18 (second half) / FX-009-07: a second poller on the same DB stays STANDBY and never calls /changes; takes over when the holder stops", async () => {
    expect(pipe).not.toBeNull();
    const holder = pipe as Pipeline; // its poller holds advisory lock 7100009
    const proxy2 = await startFaultProxy(sim.baseUrl);
    const cap = capture();
    const pool2 = new Pool({ connectionString: W().worker, max: 3 });
    const producer2 = createIdempotentProducer(kafka);
    await producer2.connect();
    const second = createCursorPoller({
      connector: new CctnsConnector({ baseUrl: proxy2.baseUrl, clientId: sim.clientId, clientSecret: sim.clientSecret, mode: "simulator" }),
      producer: producer2,
      pool: pool2,
      deadLetter: createDeadLetterQueue({ queryFn: (t, p) => pool2.query(t, p) }),
      retry: createRetryHandler({ maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 30000, jitterFactor: 0.5 }),
      intervalMs: 1000,
      log: cap.log,
    });
    try {
      await second.start();
      await new Promise((r) => setTimeout(r, 3000));
      expect(second.status()).toMatchObject({ state: "STANDBY", standbyReason: "lock" });
      expect(checkConnectorInProcess(second.status())).toBe("skipped");
      expect(proxy2.hits.filter((h) => h.path.startsWith("/changes"))).toHaveLength(0);
      expect(["IDLE", "POLLING", "PUBLISHING", "COMMITTING"]).toContain(holder.poller.status().state);
      // the holder stops (lock released) → the standby takes over within 2 intervals
      await holder.stop();
      pipe = null;
      await waitFor(async () => proxy2.hits.some((h) => h.path.startsWith("/changes")), 2500, "takeover within 2 intervals", 100);
      expect(second.status().state).not.toBe("STANDBY");
    } finally {
      await second.stop();
      await producer2.disconnect();
      await pool2.end();
      await proxy2.close();
    }
  }, 60_000);

  it("TC-009-23 / D-9.7: cursor row of the other mode → STANDBY, /ready cctns_connector down, no /changes call; reset-connector-cursor restores polling with an audit row", async () => {
    await q(W().admin, "UPDATE kavach.connector_cursor SET mode = 'real' WHERE connector = 'cctns'");
    const proxy3 = await startFaultProxy(sim.baseUrl);
    const p = await startPipeline({ kafka, sim: { ...sim, baseUrl: proxy3.baseUrl }, groupId: `g-${randomBytes(3).toString("hex")}`, consumer: false });
    try {
      await new Promise((r) => setTimeout(r, 2500));
      expect(p.poller.status()).toMatchObject({ state: "STANDBY", standbyReason: "mode", lastErrorCode: "CONNECTOR_MODE_MISMATCH" });
      expect(checkConnectorInProcess(p.poller.status())).toBe("down");
      expect(proxy3.hits.filter((h) => h.path.startsWith("/changes"))).toHaveLength(0);
      expect(p.logs.some((l) => l.level === "error" && l.message === "CONNECTOR_MODE_MISMATCH")).toBe(true);
      const to = (await maxChangeSeq(simDb.api)).toString();
      const r = await runScript("reset-connector-cursor.ts", ["--connector", "cctns", "--to", to, "--mode", "simulator", "--actor", "admin-test"]);
      expect(r.code, r.err).toBe(0);
      await waitFor(async () => proxy3.hits.some((h) => h.path.startsWith("/changes")), 10_000, "polling restored");
      expect(p.poller.status().standbyReason ?? null).toBe(null);
      const audit = await q<{ actor_user_id: string; detail: { to: string; mode: string } }>(W().worker, "SELECT actor_user_id, detail FROM kavach.audit_event WHERE action = 'connector.cursor.reset' ORDER BY audit_id DESC LIMIT 1");
      expect(audit[0]).toMatchObject({ actor_user_id: "admin-test", detail: { to, mode: "simulator" } });
      // while a poller holds the lock the script refuses (exit 1)
      await waitFor(async () => p.poller.status().state === "IDLE", 10_000, "idle");
      const refused = await runScript("reset-connector-cursor.ts", ["--connector", "cctns", "--to", "0", "--mode", "simulator", "--actor", "admin-test"]);
      expect(refused.code).toBe(1);
      expect(refused.err).toMatch(/holds the lock/);
    } finally {
      await p.stop();
      await proxy3.close();
    }
  }, 60_000);

  it("SQL invariants 1-8 hold", async () => {
    await assertInvariants(simDb.api);
  });
});

function runScript(script: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", path.join(REPO, "apps/kavach-api/scripts", script), ...args],
      { cwd: path.join(REPO, "apps/kavach-api"), env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_SSL: "false", KAVACH_WORKER_DATABASE_URL: W().worker } },
      (error, stdout, stderr) => resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out: String(stdout), err: String(stderr) }),
    );
  });
}
