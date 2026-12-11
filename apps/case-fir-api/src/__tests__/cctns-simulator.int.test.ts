// TS-FR009-INT-01 connector side, moved from apps/kavach-api/src/__tests__/events.connector.test.ts with the poller
// (ADR-006 P4-02): the cursor poller inside case-fir against the real CCTNS simulator, the case_fir database and a real
// Kafka broker. TC-009-17 (health), 18, 19, 22, 23, 48, 49, 50; AT-FR009-07, -08, -14, -17, -18 (DATA_MODEL F-010,
// F-011). "Published" is the case_fir outbox (the poller's sink; UNIQUE (topic, event_key)); the relay's Kafka side is
// asserted where the test is about delivery.
import { execFile } from "node:child_process";
import path from "node:path";
import type { Kafka } from "kafkajs";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { kafkaTransport } from "@puda/api-core";
import { CctnsConnector, createRetryHandler } from "@puda/api-integrations";
import { checkConnectorInProcess } from "../health";
import { createIngestion, type Ingestion } from "../ingestion";
import { capture, cursorOf, newPool, outboxKeysFor, resetCaseFir, testEnv, testKafka, topicKeysFor, waitFor, type LogLine } from "./helpers";
import { freshSimDb, maxChangeSeq, simInsertFir, simOpenTxn, simQuery as q, simUpdateFir, startFaultProxy, startSim, type SimDb, type SimHandle } from "./sim";

let pool: pg.Pool;
let kafka: Kafka;
let sim: SimHandle;
let simDb: SimDb;
let proxy: Awaited<ReturnType<typeof startFaultProxy>>;
let pipe: { ing: Ingestion; logs: LogLine[] } | null = null;
const unavailable = { status: 503, body: { error: "CCTNS_UNAVAILABLE", message: "test outage" }, headers: { "Retry-After": "1" } };

function startPipeline(baseUrl: string): { ing: Ingestion; logs: LogLine[] } {
  const cap = capture();
  const ing = createIngestion({
    pool,
    connector: new CctnsConnector({ baseUrl, clientId: sim.clientId, clientSecret: sim.clientSecret, mode: "simulator" }),
    transport: kafkaTransport({ brokers: testEnv().brokers, clientId: `case-fir-int-${process.pid}` }),
    pollIntervalMs: 1000,
    relayIntervalMs: 500,
    log: cap.log,
    retry: createRetryHandler({ maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 30000, jitterFactor: 0.5 }),
  });
  return { ing, logs: cap.lines };
}

/** start at the current end of the feed (R-1 step 1 style), so each test sees only its own changes */
async function seedCursorAtEnd(): Promise<void> {
  const max = await maxChangeSeq(simDb.api);
  await pool.query(
    "INSERT INTO case_fir.connector_cursor (connector, mode, cursor_value) VALUES ('cctns', 'simulator', $1) ON CONFLICT (connector) DO UPDATE SET cursor_value = EXCLUDED.cursor_value, mode = 'simulator'",
    [max.toString()],
  );
}

function runScript(script: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", path.resolve(__dirname, "../../scripts", script), ...args],
      { cwd: path.resolve(__dirname, "../.."), env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_SSL: "false", CCTNS_DATABASE_URL: testEnv().url } },
      (error, stdout, stderr) => resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out: String(stdout), err: String(stderr) }),
    );
  });
}

beforeAll(async () => {
  pool = newPool(8);
  kafka = testKafka();
  await kafkaTransport({ brokers: testEnv().brokers, clientId: "case-fir-int-topics" }).ensureTopics(["cctns.fir.v1", "cctns.fir.v1.dlq"]);
  await resetCaseFir(pool);
  simDb = await freshSimDb("connector");
  sim = await startSim(simDb.api);
  proxy = await startFaultProxy(sim.baseUrl);
  await seedCursorAtEnd();
}, 300_000);

afterAll(async () => {
  await pipe?.ing.stop();
  await proxy?.close();
  await sim?.close();
  await pool?.end();
});

describe("TS-FR009-INT-01 connector (SM-CONNECTOR-CURSOR) in case-fir against the simulator", () => {
  it("AT-FR009-08: 10 inserts + 3 updates through the write path → 13 simulator outbox rows with matching FIR id and version", async () => {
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

  it("AT-FR009-14 (first half) / FX-009-03: 2 × 503 then success → retried with increasing delay, enqueued and delivered on Kafka once", async () => {
    let failures = 0;
    proxy.setRule((r) => (r.path.startsWith("/changes") && failures < 2 ? (failures++, unavailable) : null));
    pipe = startPipeline(proxy.baseUrl);
    await pipe.ing.start();
    const f = await simInsertFir(simDb.api);
    await waitFor(async () => (await outboxKeysFor(pool, f.firId)).length === 1, 30_000, "enqueued");
    const retries = pipe.logs.filter((l) => l.message === "cctns connector retry").map((l) => Number(l.fields?.delay_ms));
    expect(retries.length).toBeGreaterThanOrEqual(2);
    expect(retries[1]).toBeGreaterThan(retries[0] - 600); // exponential (with jitter): 1-1.5 s, then 2-3 s
    expect(retries[0]).toBeGreaterThanOrEqual(1000);
    expect(retries[1]).toBeGreaterThanOrEqual(2000);
    expect((await pool.query("SELECT 1 FROM case_fir.connector_dead_letter WHERE connector_name = 'cctns'")).rowCount).toBe(0);
    await waitFor(async () => (await topicKeysFor(kafka, f.firId)).length === 1, 30_000, "on Kafka", 1000);
    await new Promise((r) => setTimeout(r, 2500));
    expect(await topicKeysFor(kafka, f.firId)).toEqual([`${f.firId}:${f.version}`]);
    expect(await outboxKeysFor(pool, f.firId)).toEqual([`${f.firId}:${f.version}`]);
    proxy.setRule(null);
  }, 90_000);

  it("TC-009-17/18/19, AT-FR009-14, -17, -18 (first half): outage → dead letter + DEGRADED; repeat failure upserts (retry_count 1); recovery auto-resolves and enqueues the range once", async () => {
    expect(pipe).not.toBeNull();
    const p = pipe as { ing: Ingestion; logs: LogLine[] };
    await waitFor(async () => p.ing.poller.status().state === "IDLE", 10_000, "idle");
    const before = await cursorOf(pool);
    proxy.setRule((r) => (r.path.startsWith("/changes") ? unavailable : null));
    const during = [await simInsertFir(simDb.api), await simInsertFir(simDb.api)];
    // first failed cycle: 4 attempts, then T-CC-08
    await waitFor(async () => p.ing.poller.status().state === "DEGRADED", 40_000, "DEGRADED");
    const dl1 = (await pool.query<{ external_id: string; source: string; retry_count: number; error_message: string }>(
      "SELECT external_id, source, retry_count, error_message FROM case_fir.connector_dead_letter WHERE connector_name = 'cctns'",
    )).rows;
    expect(dl1).toHaveLength(1);
    const after = before > 1000n ? before - 1000n : 0n;
    expect(dl1[0]).toMatchObject({ source: "cctns-changes", external_id: String(after + 1n), retry_count: 0 });
    expect(dl1[0].error_message).toMatch(/^CCTNS_UNAVAILABLE/);
    expect(p.logs.some((l) => l.message === "CONNECTOR_DEAD_LETTERED")).toBe(true);
    expect(checkConnectorInProcess(p.ing.poller.status())).toBe("degraded"); // TC-009-17 health
    expect(await cursorOf(pool)).toBe(before); // cursor not advanced
    // second cycle ≥ 30 s later (T-CC-09) fails again → same row, retry_count 1 (FX-009-05)
    await waitFor(
      async () => {
        const r = (await pool.query<{ retry_count: number }>("SELECT retry_count FROM case_fir.connector_dead_letter WHERE connector_name = 'cctns'")).rows;
        return r.length === 1 && r[0].retry_count === 1;
      },
      80_000,
      "retry_count 1",
      1000,
    );
    // end of outage: the next successful cycle deletes the dead letter and enqueues the backlog exactly once
    proxy.setRule(null);
    await waitFor(async () => (await pool.query("SELECT 1 FROM case_fir.connector_dead_letter WHERE connector_name = 'cctns'")).rowCount === 0, 60_000, "dead letter resolved", 1000);
    for (const f of during) expect(await outboxKeysFor(pool, f.firId)).toEqual([`${f.firId}:${f.version}`]);
    expect(p.ing.poller.status().state).toBe("IDLE");
    // the recovery cycle reports the backlog's age as lag (> 60 s after this outage); the next idle cycle clears it
    await waitFor(async () => checkConnectorInProcess(p.ing.poller.status()) === "up", 10_000, "health up");
    expect(await cursorOf(pool)).toBeGreaterThan(before);
  }, 200_000);

  it("TC-009-48 / AT-FR009-07: rolled-back FIR → no simulator outbox row, no event; the committed one → exactly one event", async () => {
    const c = await simOpenTxn(simDb.api);
    const rb = await simInsertFir(simDb.api, {}, c);
    await c.query("ROLLBACK");
    await c.end();
    const ok = await simInsertFir(simDb.api);
    expect((await q(simDb.api, "SELECT 1 FROM cctns_outbox.fir_change WHERE fir_id = $1", [rb.firId])).length).toBe(0);
    await waitFor(async () => (await outboxKeysFor(pool, ok.firId)).length === 1, 30_000, "committed FIR enqueued");
    await new Promise((r) => setTimeout(r, 3000)); // ≥ 3 poll intervals
    expect(await outboxKeysFor(pool, rb.firId)).toEqual([]);
    expect(await outboxKeysFor(pool, ok.firId)).toEqual([`${ok.firId}:${ok.version}`]);
  }, 60_000);

  it("TC-009-49 / F-010: a late-committing lower change_seq is never skipped (FR-003 lock 7300201 + watermark)", async () => {
    const b = await simOpenTxn(simDb.api);
    const fb = await simInsertFir(simDb.api, {}, b); // B holds the outbox lock until it commits
    const a = await simOpenTxn(simDb.api);
    const fa = simInsertFir(simDb.api, {}, a); // blocks on pg_advisory_xact_lock(7300201)
    const cursorBefore = await cursorOf(pool);
    await new Promise((r) => setTimeout(r, 3500)); // 3 poll intervals
    const conn = new CctnsConnector({ baseUrl: sim.baseUrl, clientId: sim.clientId, clientSecret: sim.clientSecret, mode: "simulator" });
    const feed = await conn.listChanges(cursorBefore > 1000n ? cursorBefore - 1000n : 0n, 1000);
    expect(feed.items.some((i) => i.fir_id === fb.firId)).toBe(false);
    expect(await cursorOf(pool)).toBe(cursorBefore);
    await b.query("COMMIT");
    const ra = await fa;
    await a.query("COMMIT");
    await b.end();
    await a.end();
    await waitFor(async () => (await outboxKeysFor(pool, fb.firId)).length === 1 && (await outboxKeysFor(pool, ra.firId)).length === 1, 30_000, "both enqueued");
    const seqs = await q<{ fir_id: string; change_seq: string }>(simDb.api, "SELECT fir_id, change_seq FROM cctns_outbox.fir_change WHERE fir_id = ANY($1::bigint[])", [[fb.firId, ra.firId]]);
    const sb = BigInt(seqs.find((s) => Number(s.fir_id) === fb.firId)!.change_seq);
    const sa = BigInt(seqs.find((s) => Number(s.fir_id) === ra.firId)!.change_seq);
    expect(sb < sa).toBe(true);
  }, 60_000);

  it("TC-009-50 / F-011: a child-table write (t_arrest) emits a new version and a new event key", async () => {
    const f = await simInsertFir(simDb.api, { accused: [{ gender: "M", age: 40 }] });
    await waitFor(async () => (await outboxKeysFor(pool, f.firId)).length === 1, 30_000, "v1 enqueued");
    const person = await q<{ person_id: string }>(simDb.api, "SELECT person_id FROM cctns.t_fir_person WHERE fir_id = $1 AND role_cd = 'ACC'", [f.firId]);
    await q(simDb.api, "INSERT INTO cctns.t_arrest (fir_id, person_id, arrest_type_cd, arrest_dt, ps_cd) VALUES ($1, $2, 'ARR', now() AT TIME ZONE 'Asia/Kolkata', $3)", [f.firId, person[0].person_id, f.psCd]);
    const v = await q<{ record_version: number }>(simDb.api, "SELECT record_version FROM cctns.t_fir_registration WHERE fir_id = $1", [f.firId]);
    expect(v[0].record_version).toBe(f.version + 1);
    await waitFor(async () => (await outboxKeysFor(pool, f.firId)).includes(`${f.firId}:${f.version + 1}`), 30_000, "v2 enqueued");
  }, 60_000);

  it("TC-009-22 / AT-FR009-18 (second half) / FX-009-07: a second instance on the same DB stays STANDBY and never calls /changes; takes over when the holder stops", async () => {
    expect(pipe).not.toBeNull();
    const holder = pipe as { ing: Ingestion; logs: LogLine[] }; // its poller holds advisory lock 7100009
    const proxy2 = await startFaultProxy(sim.baseUrl);
    const second = startPipeline(proxy2.baseUrl);
    try {
      await second.ing.start();
      await new Promise((r) => setTimeout(r, 3000));
      expect(second.ing.poller.status()).toMatchObject({ state: "STANDBY", standbyReason: "lock" });
      expect(checkConnectorInProcess(second.ing.poller.status())).toBe("skipped");
      expect(proxy2.hits.filter((h) => h.path.startsWith("/changes"))).toHaveLength(0);
      expect(["IDLE", "POLLING", "PUBLISHING", "COMMITTING"]).toContain(holder.ing.poller.status().state);
      // the holder stops (lock released) → the standby takes over within 2 intervals
      await holder.ing.stop();
      pipe = null;
      await waitFor(async () => proxy2.hits.some((h) => h.path.startsWith("/changes")), 2500, "takeover within 2 intervals", 100);
      expect(second.ing.poller.status().state).not.toBe("STANDBY");
    } finally {
      await second.ing.stop();
      await proxy2.close();
    }
  }, 60_000);

  it("TC-009-23 / D-9.7: cursor row of the other mode → STANDBY, /ready cctns_connector down, no /changes call; reset-connector-cursor restores polling with an audit row", async () => {
    await pool.query("UPDATE case_fir.connector_cursor SET mode = 'real' WHERE connector = 'cctns'");
    const proxy3 = await startFaultProxy(sim.baseUrl);
    const p = startPipeline(proxy3.baseUrl);
    try {
      await p.ing.start();
      await new Promise((r) => setTimeout(r, 2500));
      expect(p.ing.poller.status()).toMatchObject({ state: "STANDBY", standbyReason: "mode", lastErrorCode: "CONNECTOR_MODE_MISMATCH" });
      expect(checkConnectorInProcess(p.ing.poller.status())).toBe("down");
      expect(proxy3.hits.filter((h) => h.path.startsWith("/changes"))).toHaveLength(0);
      expect(p.logs.some((l) => l.level === "error" && l.message === "CONNECTOR_MODE_MISMATCH")).toBe(true);
      const to = (await maxChangeSeq(simDb.api)).toString();
      const r = await runScript("reset-connector-cursor.ts", ["--connector", "cctns", "--to", to, "--mode", "simulator", "--actor", "admin-test"]);
      expect(r.code, r.err).toBe(0);
      await waitFor(async () => proxy3.hits.some((h) => h.path.startsWith("/changes")), 10_000, "polling restored");
      expect(p.ing.poller.status().standbyReason ?? null).toBe(null);
      const audit = (await pool.query<{ actor_user_id: string; detail: { to: string; mode: string } }>("SELECT actor_user_id, detail FROM case_fir.audit_event WHERE action = 'connector.cursor.reset' ORDER BY audit_id DESC LIMIT 1")).rows;
      expect(audit[0]).toMatchObject({ actor_user_id: "admin-test", detail: { to, mode: "simulator" } });
      // while a poller holds the lock the script refuses (exit 1)
      await waitFor(async () => p.ing.poller.status().state === "IDLE", 10_000, "idle");
      const refused = await runScript("reset-connector-cursor.ts", ["--connector", "cctns", "--to", "0", "--mode", "simulator", "--actor", "admin-test"]);
      expect(refused.code).toBe(1);
      expect(refused.err).toMatch(/holds the lock/);
    } finally {
      await p.ing.stop();
      await proxy3.close();
    }
  }, 60_000);

  it("SQL invariants hold: cursor numeric and ≤ the feed's max change_seq; no dead letter at or below the cursor; outbox keys <fir_id>:<version>, ordering key = fir_id", async () => {
    const maxSeq = await maxChangeSeq(simDb.api);
    const one = async (sql: string, params: unknown[] = []) => Number((await pool.query<{ n: string }>(sql, params)).rows[0].n);
    expect(await one("SELECT count(*) AS n FROM case_fir.connector_cursor WHERE connector = 'cctns' AND (cursor_value !~ '^[0-9]+$' OR cursor_value::bigint > $1::bigint)", [maxSeq.toString()])).toBe(0);
    expect(
      await one("SELECT count(*) AS n FROM case_fir.connector_dead_letter d, case_fir.connector_cursor c WHERE c.connector = 'cctns' AND d.connector_name = 'cctns' AND d.external_id ~ '^[0-9]+$' AND d.external_id::bigint <= c.cursor_value::bigint"),
    ).toBe(0);
    // ADR-006 D-P4-4: the outbox also carries audit.event.v1 (the TC-009-23 cursor reset above); FIR rows keep their key
    // invariant, audit rows are keyed by data.audit_id, and nothing else is in the outbox.
    expect(await one("SELECT count(*) AS n FROM case_fir.event_outbox WHERE topic NOT IN ('cctns.fir.v1', 'audit.event.v1')")).toBe(0);
    expect(await one("SELECT count(*) AS n FROM case_fir.event_outbox WHERE topic = 'cctns.fir.v1' AND (event_key !~ '^[0-9]+:[0-9]+$' OR split_part(event_key, ':', 1) <> ordering_key)")).toBe(0);
    expect(await one("SELECT count(*) AS n FROM case_fir.event_outbox WHERE topic = 'audit.event.v1' AND (event_key <> envelope->'data'->>'audit_id' OR ordering_key <> event_key)")).toBe(0);
    expect(await one("SELECT count(*) AS n FROM case_fir.event_outbox WHERE topic = 'cctns.fir.v1'")).toBeGreaterThan(0);
  });
});
