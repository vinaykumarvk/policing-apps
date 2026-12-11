// D-P4-2 ingestion on the real case_fir database and a real Kafka broker: one cctns.fir.v1 platform envelope per
// change, enqueued in the transaction that advances the cursor; the api-core relay publishes; a restart publishes
// nothing twice; a feed defect never reaches the outbox; Kafka down holds the events in the outbox (the cursor is
// decoupled from the broker) and they are published once after recovery (TC-009-41, case-fir side).
import type { Kafka } from "kafkajs";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { kafkaTransport, memoryTransport, validatePlatformEvent, type EventTransport } from "@puda/api-core";
import { CctnsConnector } from "@puda/api-integrations";
import { createIngestion, type Ingestion } from "../ingestion";
import { capture, cursorOf, firBase, newPool, outboxKeysFor, readTopic, resetCaseFir, startFakeFeed, testEnv, testKafka, waitFor, type FakeFeed } from "./helpers";

let pool: pg.Pool;
let kafka: Kafka;
let feed: FakeFeed;
const live: Ingestion[] = [];
const noDelay = { calculateDelay: () => 10 };

function ingest(transport: EventTransport | null, o: { pollIntervalMs?: number; relayIntervalMs?: number; feedUrl?: string } = {}) {
  const cap = capture();
  const ing = createIngestion({
    pool,
    connector: new CctnsConnector({ baseUrl: o.feedUrl ?? feed.baseUrl, clientId: feed.clientId, clientSecret: feed.clientSecret, mode: "simulator" }),
    transport,
    pollIntervalMs: o.pollIntervalMs ?? 0,
    relayIntervalMs: o.relayIntervalMs ?? 0,
    log: cap.log,
    retry: noDelay,
  });
  live.push(ing);
  return { ing, logs: cap.lines };
}

function kt(): EventTransport {
  return kafkaTransport({ brokers: testEnv().brokers, clientId: `case-fir-test-${process.pid}` });
}

async function stopAll(): Promise<void> {
  while (live.length) await live.pop()?.stop();
}

beforeAll(async () => {
  pool = newPool();
  kafka = testKafka();
  await kt().ensureTopics(["cctns.fir.v1", "cctns.fir.v1.dlq"]);
});
beforeEach(async () => {
  await resetCaseFir(pool);
  feed = await startFakeFeed();
});
afterEach(async () => {
  await stopAll();
  await feed.close();
});
afterAll(async () => {
  await pool.end();
});

describe("case-fir CCTNS ingestion (D-P4-2)", () => {
  it("one valid platform envelope per change in the outbox; cursor = the feed's next_after; envelopes on Kafka keyed by fir_id", async () => {
    const f = firBase();
    feed.push({ fir_id: f, ps_cd: "PS0412" }, { fir_id: f + 1, ps_cd: "PS0413" }, { fir_id: f, record_version: 2, ps_cd: "PS0412" });
    const { ing } = ingest(kt());
    await ing.start();
    const st = await ing.pollNow();
    expect(st).toMatchObject({ state: "IDLE", cursor: "3" });
    expect(await cursorOf(pool)).toBe(3n);
    const rows = (await pool.query<{ event_key: string; ordering_key: string; envelope: Record<string, unknown> }>("SELECT event_key, ordering_key, envelope FROM case_fir.event_outbox ORDER BY id")).rows;
    expect(rows.map((r) => r.event_key)).toEqual([`${f}:1`, `${f + 1}:1`, `${f}:2`]);
    expect(rows.map((r) => r.ordering_key)).toEqual([String(f), String(f + 1), String(f)]);
    for (const r of rows) {
      const env = validatePlatformEvent("cctns.fir.v1", r.envelope);
      expect(env).toMatchObject({ producer: "case-fir", actor: { sub: "case-fir", kind: "service" }, data_classification: "synthetic", data: { source: { connector: "cctns", mode: "simulator" } } });
      expect(env.scope.nodes).toEqual([`ps:${(env.data as { ps_cd: string }).ps_cd}`]);
    }
    await waitFor(async () => Number((await pool.query("SELECT count(*) n FROM case_fir.event_outbox WHERE published_at IS NULL")).rows[0].n) === 0, 30_000, "relay published");
    const mine = (await readTopic(kafka, "cctns.fir.v1")).filter((m) => [String(f), String(f + 1)].includes(m.key));
    expect(mine.map((m) => JSON.parse(m.value).event_key).sort()).toEqual([`${f + 1}:1`, `${f}:1`, `${f}:2`].sort());
    expect(mine.every((m) => m.headers.schema === "cctns.fir.v1" && m.headers.producer === "case-fir" && m.headers.event_id === JSON.parse(m.value).event_id)).toBe(true);
    // per-FIR order on one partition (key = fir_id)
    const pf = mine.filter((m) => m.key === String(f));
    expect(new Set(pf.map((m) => m.partition)).size).toBe(1);
    expect(pf.map((m) => JSON.parse(m.value).event_key)).toEqual([`${f}:1`, `${f}:2`]);
  });

  it("restart: a new instance re-scans the window and publishes nothing twice; new changes once", async () => {
    const f = firBase();
    feed.push({ fir_id: f }, { fir_id: f + 1 });
    const a = ingest(kt());
    await a.ing.start();
    await a.ing.pollNow();
    await waitFor(async () => (await a.ing.sweepNow())?.published === 0, 30_000, "drained");
    await a.ing.stop();
    live.length = 0;
    feed.push({ fir_id: f + 2 });
    const b = ingest(kt());
    await b.ing.start();
    await b.ing.pollNow();
    await waitFor(async () => Number((await pool.query("SELECT count(*) n FROM case_fir.event_outbox WHERE published_at IS NULL")).rows[0].n) === 0 && b.ing.relayReady(), 30_000, "drained");
    expect(b.logs.filter((l) => l.fields?.metric === "kavach_connector_poll").at(-1)?.fields).toMatchObject({ items: 3, published: 1 });
    const keys = (await readTopic(kafka, "cctns.fir.v1")).map((m) => JSON.parse(m.value) as { event_key: string; data: { fir_id: number } }).filter((e) => e.data.fir_id >= f && e.data.fir_id <= f + 2).map((e) => e.event_key);
    expect(keys.sort()).toEqual([`${f}:1`, `${f + 1}:1`, `${f + 2}:1`].sort());
  });

  it("the outbox rows and the cursor advance commit together: a failing cursor update leaves no outbox row", async () => {
    const f = firBase();
    const { ing, logs } = ingest(null);
    await ing.pollNow(); // creates the cursor row (empty feed)
    feed.push({ fir_id: f }, { fir_id: f + 1 });
    await pool.query(`CREATE OR REPLACE FUNCTION case_fir.t_fail_cursor() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected cursor failure'; END $$`);
    await pool.query("CREATE TRIGGER t_fail_cursor BEFORE UPDATE OF cursor_value ON case_fir.connector_cursor FOR EACH ROW EXECUTE FUNCTION case_fir.t_fail_cursor()");
    try {
      await ing.pollNow();
      expect(logs.some((l) => l.message === "cctns connector cycle failed" && /injected cursor failure/.test(String(l.fields?.error)))).toBe(true);
      expect(await outboxKeysFor(pool, f)).toEqual([]);
      expect(await cursorOf(pool)).toBe(0n);
    } finally {
      await pool.query("DROP TRIGGER t_fail_cursor ON case_fir.connector_cursor; DROP FUNCTION case_fir.t_fail_cursor()");
    }
    await ing.pollNow();
    expect(await outboxKeysFor(pool, f)).toEqual([`${f}:1`]);
    expect(await cursorOf(pool)).toBe(2n);
  });

  it("a schema-invalid change never reaches the outbox: dead letter VALIDATION_ERROR, cursor stays, page not passed", async () => {
    const f = firBase();
    feed.push({ fir_id: f, ps_cd: "PS-CODE-TOO-LONG-FOR-CCTNS" });
    const { ing } = ingest(null);
    await ing.pollNow();
    expect(ing.poller.status()).toMatchObject({ state: "DEGRADED", lastErrorCode: "VALIDATION_ERROR" });
    expect(await outboxKeysFor(pool, f)).toEqual([]);
    expect(await cursorOf(pool)).toBe(0n);
    const dl = (await pool.query("SELECT source, external_id, error_message FROM case_fir.connector_dead_letter WHERE connector_name = 'cctns'")).rows;
    expect(dl).toHaveLength(1);
    expect(dl[0]).toMatchObject({ source: "cctns-publish", external_id: "1" });
    expect(dl[0].error_message).toMatch(/^VALIDATION_ERROR/);
  });

  it("TC-009-41 (case-fir side): transport down → the cursor still advances, the events wait in the outbox, then publish once", async () => {
    const f = firBase();
    let down = true;
    const mem = memoryTransport({ fail: () => (down ? new Error("broker unavailable") : undefined) });
    const { ing } = ingest(mem, { relayIntervalMs: 200 });
    feed.push({ fir_id: f }, { fir_id: f + 1 });
    await ing.start();
    await ing.pollNow();
    expect(await cursorOf(pool)).toBe(2n);
    await waitFor(async () => Number((await pool.query("SELECT min(attempts) a FROM case_fir.event_outbox")).rows[0].a) >= 1, 10_000, "failed publish attempts");
    expect(Number((await pool.query("SELECT count(*) n FROM case_fir.event_outbox WHERE published_at IS NULL")).rows[0].n)).toBe(2);
    expect(mem.published.filter((m) => m.topic === "cctns.fir.v1")).toHaveLength(0);
    down = false;
    await waitFor(async () => Number((await pool.query("SELECT count(*) n FROM case_fir.event_outbox WHERE published_at IS NULL")).rows[0].n) === 0, 15_000, "published after recovery");
    await new Promise((r) => setTimeout(r, 600));
    expect(mem.published.filter((m) => m.topic === "cctns.fir.v1").map((m) => JSON.parse(m.value.toString()).event_key).sort()).toEqual([`${f}:1`, `${f + 1}:1`].sort());
  });

  it("EVENT_TRANSPORT unset: the relay is disabled with a startup log line; events stay in the outbox", async () => {
    const f = firBase();
    feed.push({ fir_id: f });
    const { ing, logs } = ingest(null);
    await ing.start();
    await ing.pollNow();
    expect(logs.some((l) => /outbox relay disabled/.test(l.message))).toBe(true);
    expect(await ing.sweepNow()).toBeNull();
    expect((await pool.query("SELECT published_at FROM case_fir.event_outbox")).rows).toEqual([{ published_at: null }]);
  });

  it("the poll interval runs cycles on its own (CASE_FIR_POLL_INTERVAL_MS)", async () => {
    const f = firBase();
    const { ing } = ingest(null, { pollIntervalMs: 1000 });
    await ing.start();
    feed.push({ fir_id: f });
    await waitFor(async () => (await outboxKeysFor(pool, f)).length === 1, 10_000, "polled by the interval");
    expect(feed.hits.filter((h) => h.path === "/changes").length).toBeGreaterThanOrEqual(1);
  });
});
