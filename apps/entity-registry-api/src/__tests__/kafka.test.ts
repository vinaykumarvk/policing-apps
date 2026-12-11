// EVENT_TRANSPORT=kafka on a real broker: the in-process consumer (group entity-registry) applies entity.observed.v1
// from Kafka, and the outbox relay publishes entity.resolved.v1 back to Kafka.
import { randomBytes, randomUUID } from "node:crypto";
import { Kafka, logLevel } from "kafkajs";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { kafkaTransport } from "@puda/api-core";
import { createRuntime } from "../runtime";
import { newPool, observation, PS_A, resetRegistry, STATIONS, testEnv, waitFor } from "./helpers";

let pool: pg.Pool;
let runtime: ReturnType<typeof createRuntime> | null = null;
beforeAll(async () => {
  pool = newPool();
  await resetRegistry(pool);
});
afterAll(async () => {
  await runtime?.stop();
  await pool?.end();
});

describe("Kafka runner", () => {
  it("consumes entity.observed.v1 from Kafka and relays entity.resolved.v1 to Kafka", async () => {
    const { brokers } = testEnv();
    const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
    runtime = createRuntime({
      pool,
      transport: kafkaTransport({ brokers, clientId: "entity-registry-test" }),
      kind: "kafka",
      brokers,
      relayIntervalMs: 200,
      stations: STATIONS,
      log: quiet,
    });
    runtime.start();
    const recordId = `subject:kafka-${randomBytes(4).toString("hex")}`;
    const env = observation({ service: "dopams", recordId, nodes: [PS_A[1]], input: { phones: ["9876511111"], name: "Kafka Test", age: 22 } });
    const kafka = new Kafka({ clientId: "entity-registry-test-producer", brokers, logLevel: logLevel.NOTHING });
    const producer = kafka.producer();
    await producer.connect();
    await waitFor(async () => runtime!.consumerRunning?.() ?? false, 90_000, "consumer running");
    await producer.send({ topic: "entity.observed.v1", messages: [{ key: `dopams:${recordId}`, value: JSON.stringify(env) }] });
    await producer.disconnect();

    const entityId = await waitFor(async () => {
      const r = await pool.query<{ entity_id: string }>(
        `SELECT m.entity_id FROM entity_registry.entity_member m JOIN entity_registry.observation o USING (source_key) WHERE o.record_id = $1`,
        [recordId],
      );
      return r.rows[0]?.entity_id;
    }, 90_000, "observation applied");
    await waitFor(async () => {
      const r = await pool.query(`SELECT 1 FROM entity_registry.event_outbox WHERE topic = 'entity.resolved.v1' AND published_at IS NOT NULL`);
      return (r.rowCount ?? 0) > 0;
    }, 60_000, "resolved event published");

    const consumer = kafka.consumer({ groupId: `entity-registry-test-${randomUUID()}` });
    await consumer.connect();
    await consumer.subscribe({ topic: "entity.resolved.v1", fromBeginning: true });
    let seen: Record<string, any> | null = null;
    await consumer.run({
      eachMessage: async ({ message }) => {
        const e = JSON.parse(message.value!.toString());
        if (e?.data?.entity_id === entityId) seen = e;
      },
    });
    await waitFor(async () => seen, 60_000, "resolved event on Kafka");
    await consumer.disconnect();
    expect(seen!.data).toMatchObject({ entity_id: entityId, entity_version: 1, resolution_method: "deterministic" });
    expect(seen!.producer).toBe("entity-registry");
  }, 240_000);
});
