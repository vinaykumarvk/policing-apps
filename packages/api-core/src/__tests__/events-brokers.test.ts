// ADR-006 D-P4-1 broker tests: kafkaTransport + runKafkaConsumer against a real broker (KAFKA_BROKERS, auto-create
// off) and pubsubTransport against the Pub/Sub emulator (PUBSUB_EMULATOR_HOST, PUBSUB_PROJECT_ID). They run whenever
// those variables are set (the P4-01 oracle sets them); the outbox / consumed tables are the in-memory fake.
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { Kafka, logLevel } from "kafkajs";
import type { Pool } from "pg";
import {
  buildEnvelope, createEventConsumer, createOutboxRelay, enqueueEvent, kafkaTransport, pubsubTransport, runKafkaConsumer, transportFromEnv,
  type EventConsumer,
} from "../events";
import { fakePool, inTx } from "./events-fake-pg";
import { firArgs } from "./events-fixtures";

const S = "broker_evt";
const quiet = { warn() {}, error() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const BROKERS = (process.env.KAFKA_BROKERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const EMULATOR = process.env.PUBSUB_EMULATOR_HOST ?? "";
const PROJECT = process.env.PUBSUB_PROJECT_ID || "adr006-p4-unit";
const base = Math.floor(Math.random() * 400_000) + 500_000;

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 30_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await cond()) return true; await sleep(250); }
  return cond();
}

describe.skipIf(BROKERS.length === 0)("event chassis on a real Kafka broker (KAFKA_BROKERS)", () => {
  const kt = kafkaTransport({ brokers: BROKERS, clientId: "api-core-test" });
  const stops: Array<() => Promise<void>> = [];
  afterAll(async () => { for (const s of stops) await s().catch(() => undefined); await kt.close(); });

  it("ensureTopics creates the topic and its DLQ (auto-create is off); a second call is a no-op", async () => {
    await kt.ensureTopics(["cctns.fir.v1", "cctns.fir.v1.dlq"]);
    await kt.ensureTopics(["cctns.fir.v1", "cctns.fir.v1.dlq"]);
    const admin = new Kafka({ clientId: "api-core-test-admin", brokers: BROKERS, logLevel: logLevel.NOTHING }).admin();
    await admin.connect();
    const topics = await admin.listTopics();
    await admin.disconnect();
    expect(topics).toEqual(expect.arrayContaining(["cctns.fir.v1", "cctns.fir.v1.dlq"]));
  }, 60_000);

  it("relay -> kafkaTransport -> runKafkaConsumer: key = fir_id, envelope headers, per-key order, handler once, offsets committed after handling", async () => {
    const p = fakePool();
    const fir = base + 1;
    for (const v of [1, 2, 3]) await inTx(p, (c) => enqueueEvent(c as never, buildEnvelope(firArgs(fir, v)), { schema: S }));
    expect(await createOutboxRelay({ pool: p as unknown as Pool, transport: kt, schema: S }).sweep()).toEqual({ published: 3, failed: 0 });

    const seen: Array<{ key: string; event_key: string; event_id: string; hdr: string }> = [];
    const consumer = createEventConsumer({
      consumer: "api-core-kafka", pool: p as unknown as Pool, schema: S, dlq: kt, logger: quiet,
      async handle(e) { if (e.data.fir_id === fir) seen.push({ key: String(e.data.fir_id), event_key: e.event_key, event_id: e.event_id, hdr: "" }); },
    });
    const groupId = `api-core-${randomUUID()}`;
    const runner = await runKafka(consumer, groupId);
    stops.push(runner.stop);
    expect(await waitFor(() => seen.length >= 3)).toBe(true);
    expect(seen.map((s) => s.event_key)).toEqual([`${fir}:1`, `${fir}:2`, `${fir}:3`]);
    await runner.stop();

    // Raw read: message key and headers.
    const raw = await readTopic("cctns.fir.v1", (m) => m.key === String(fir), 3);
    expect(raw).toHaveLength(3);
    for (const m of raw) {
      const env = JSON.parse(m.value);
      expect(m.key).toBe(String(fir));
      expect(m.headers).toMatchObject({ schema: "cctns.fir.v1", producer: "case-fir", event_id: env.event_id, correlation_id: env.correlation_id });
    }

    // The same group resumes after the committed offsets: nothing of ours is handled again.
    const again: string[] = [];
    const c2 = createEventConsumer({ consumer: "api-core-kafka-2", pool: fakePool() as unknown as Pool, schema: S, dlq: kt, logger: quiet,
      async handle(e) { if (e.data.fir_id === fir) again.push(e.event_key); } });
    const r2 = await runKafka(c2, groupId);
    stops.push(r2.stop);
    await sleep(4000);
    await r2.stop();
    expect(again).toEqual([]);
  }, 120_000);

  it("a failing handler dead-letters to cctns.fir.v1.dlq on the broker with error + attempts headers", async () => {
    const p = fakePool();
    const fir = base + 2;
    await inTx(p, (c) => enqueueEvent(c as never, buildEnvelope(firArgs(fir)), { schema: S }));
    await createOutboxRelay({ pool: p as unknown as Pool, transport: kt, schema: S }).sweep();
    const consumer = createEventConsumer({ consumer: "api-core-kafka-dlq", pool: p as unknown as Pool, schema: S, dlq: kt, maxAttempts: 2, retryDelayMs: 0, logger: quiet,
      async handle(e) { if (e.data.fir_id === fir) throw new Error("broker test failure"); } });
    const runner = await runKafka(consumer, `api-core-${randomUUID()}`);
    stops.push(runner.stop);
    const dlq = await readTopic("cctns.fir.v1.dlq", (m) => m.key === String(fir), 1, 60_000);
    await runner.stop();
    expect(dlq).toHaveLength(1);
    expect(dlq[0].headers).toMatchObject({ error: "broker test failure", attempts: "2", schema: "cctns.fir.v1" });
    expect(JSON.parse(dlq[0].value).event_key).toBe(`${fir}:1`);
  }, 120_000);

  it("transportFromEnv(EVENT_TRANSPORT=kafka) publishes to the broker", async () => {
    const t = transportFromEnv({ EVENT_TRANSPORT: "kafka", KAFKA_BROKERS: BROKERS.join(",") });
    const fir = base + 3;
    const env = buildEnvelope(firArgs(fir));
    await t.publish("cctns.fir.v1", [{ key: String(fir), orderingKey: String(fir), value: Buffer.from(JSON.stringify(env)), headers: { event_id: env.event_id } }]);
    await t.close();
    const got = await readTopic("cctns.fir.v1", (m) => m.key === String(fir), 1);
    expect(got.map((m) => JSON.parse(m.value).event_id)).toEqual([env.event_id]);
  }, 120_000);
});

async function runKafka(consumer: EventConsumer, groupId: string) {
  return runKafkaConsumer(consumer, { brokers: BROKERS, groupId, topics: ["cctns.fir.v1"], logger: quiet });
}

async function readTopic(topic: string, match: (m: { key: string }) => boolean, want: number, ms = 30_000) {
  const c = new Kafka({ clientId: "api-core-test-reader", brokers: BROKERS, logLevel: logLevel.NOTHING }).consumer({ groupId: `api-core-read-${randomUUID()}` });
  const out: Array<{ key: string; value: string; headers: Record<string, string> }> = [];
  await c.connect();
  await c.subscribe({ topic, fromBeginning: true });
  await c.run({ eachMessage: async ({ message }) => {
    const m = { key: message.key?.toString() ?? "", value: message.value?.toString() ?? "", headers: Object.fromEntries(Object.entries(message.headers ?? {}).map(([k, v]) => [k, String(v)])) };
    if (match(m)) out.push(m);
  } });
  await waitFor(() => out.length >= want, ms);
  await c.disconnect();
  return out;
}

describe.skipIf(!EMULATOR)("event chassis on the Pub/Sub emulator (PUBSUB_EMULATOR_HOST)", () => {
  const host = `http://${EMULATOR}`;
  const pt = pubsubTransport({ projectId: PROJECT });
  afterAll(async () => { await pt.close(); });

  it("ensureTopics creates missing topics idempotently; relay publishes with orderingKey = fir_id, envelope attributes, per-key order", async () => {
    await pt.ensureTopics(["cctns.fir.v1", "cctns.fir.v1.dlq"]);
    await pt.ensureTopics(["cctns.fir.v1"]);
    const sub = `api-core-sub-${randomUUID()}`;
    const r = await fetch(`${host}/v1/projects/${PROJECT}/subscriptions/${sub}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ topic: `projects/${PROJECT}/topics/cctns.fir.v1`, enableMessageOrdering: true }),
    });
    expect(r.status).toBe(200);
    const dlqTopic = await fetch(`${host}/v1/projects/${PROJECT}/topics/cctns.fir.v1.dlq`);
    expect(dlqTopic.status).toBe(200);

    const p = fakePool();
    const fir = base + 10;
    const envs = [1, 2, 3].map((v) => buildEnvelope(firArgs(fir, v)));
    for (const e of envs) await inTx(p, (c) => enqueueEvent(c as never, e, { schema: S }));
    expect(await createOutboxRelay({ pool: p as unknown as Pool, transport: pt, schema: S }).sweep()).toEqual({ published: 3, failed: 0 });

    let pulled: Array<{ message: { data: string; orderingKey?: string; attributes?: Record<string, string> } }> = [];
    await waitFor(async () => {
      const pr = await fetch(`${host}/v1/projects/${PROJECT}/subscriptions/${sub}:pull`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxMessages: 10 }),
      });
      pulled = pulled.concat(((await pr.json()) as { receivedMessages?: typeof pulled }).receivedMessages ?? []);
      return pulled.length >= 3;
    });
    const got = pulled.map((m) => ({ m: m.message, env: JSON.parse(Buffer.from(m.message.data, "base64").toString()) }));
    expect(got.map((g) => g.env.event_key)).toEqual([`${fir}:1`, `${fir}:2`, `${fir}:3`]);
    for (const g of got) {
      expect(g.m.orderingKey).toBe(String(fir));
      expect(g.m.attributes).toEqual({ schema: "cctns.fir.v1", producer: "case-fir", event_id: g.env.event_id, correlation_id: g.env.correlation_id });
    }
  }, 120_000);

  it("transportFromEnv(EVENT_TRANSPORT=pubsub) publishes to the emulator", async () => {
    const t = transportFromEnv({ EVENT_TRANSPORT: "pubsub", PUBSUB_PROJECT_ID: PROJECT });
    await t.ensureTopics(["audit.event.v1"]);
    const sub = `api-core-sub-${randomUUID()}`;
    await fetch(`${host}/v1/projects/${PROJECT}/subscriptions/${sub}`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ topic: `projects/${PROJECT}/topics/audit.event.v1` }),
    });
    await t.publish("audit.event.v1", [{ key: "k", orderingKey: "", value: Buffer.from("{}"), headers: { schema: "audit.event.v1" } }]);
    let n = 0;
    await waitFor(async () => {
      const pr = await fetch(`${host}/v1/projects/${PROJECT}/subscriptions/${sub}:pull`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxMessages: 10 }),
      });
      n += (((await pr.json()) as { receivedMessages?: unknown[] }).receivedMessages ?? []).length;
      return n >= 1;
    });
    await t.close();
    expect(n).toBe(1);
  }, 60_000);
});
