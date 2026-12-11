// EVENT_TRANSPORT=kafka on a real broker: the in-process consumers (group read-models) apply cctns.fir.v1 from Kafka,
// a Case360 read through the app emits audit.event.v1 and the outbox relay publishes it to Kafka.
import { randomUUID } from "node:crypto";
import { Kafka, logLevel } from "kafkajs";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, kafkaTransport } from "@puda/api-core";
import { buildReadSideApp } from "../app";
import { createRuntime } from "../runtime";
import { PS_A, STATIONS, firEvent, newPool, nextFirId, resetReadSide, testEnv, token, waitFor } from "./helpers";

let pool: pg.Pool;
let runtime: ReturnType<typeof createRuntime> | null = null;
beforeAll(async () => {
  pool = newPool();
  await resetReadSide(pool);
});
afterAll(async () => {
  await runtime?.stop();
  await pool?.end();
});

describe("Kafka runner", () => {
  it("consumes cctns.fir.v1 from Kafka and relays the Case360 read's audit.event.v1 to Kafka", async () => {
    const { brokers } = testEnv();
    const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
    runtime = createRuntime({
      pool,
      transport: kafkaTransport({ brokers, clientId: "read-side-test" }),
      kind: "kafka",
      brokers,
      relayIntervalMs: 200,
      stations: STATIONS,
      log: quiet,
    });
    runtime.start();
    const F = nextFirId();
    const kafka = new Kafka({ clientId: "read-side-test-producer", brokers, logLevel: logLevel.NOTHING });
    const producer = kafka.producer();
    await producer.connect();
    await waitFor(async () => runtime!.consumerRunning?.() ?? false, 90_000, "consumers running");
    await producer.send({ topic: "cctns.fir.v1", messages: [{ key: String(F), value: JSON.stringify(firEvent(F, PS_A, 1)) }] });
    await producer.disconnect();

    await waitFor(async () => {
      const r = await pool.query(`SELECT 1 FROM read_side.case_view WHERE fir_id = $1`, [F]);
      return (r.rowCount ?? 0) > 0;
    }, 90_000, "FIR applied");

    await ensureTestPlatformKey();
    const app = await buildReadSideApp({
      pool,
      internalAudience: "https://read-side.test.invalid",
      sweep: runtime.sweepNow,
      pushConsumers: null,
      afterAudit: runtime.kick,
      readiness: { consumerRunning: runtime.consumerRunning, relayReady: runtime.relayReady },
      logger: false,
    });
    const r = await app.inject({ method: "GET", url: `/api/v1/case360/fir:${F}`, headers: { authorization: `Bearer ${await token(["ap"], "officer.kafka")}` } });
    expect(r.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/ready" })).json()).toMatchObject({ checks: { event_consumers: "up" } });
    await app.close();

    await waitFor(async () => {
      const q = await pool.query(`SELECT 1 FROM read_side.event_outbox WHERE topic = 'audit.event.v1' AND published_at IS NOT NULL`);
      return (q.rowCount ?? 0) > 0;
    }, 60_000, "audit event published");

    const consumer = kafka.consumer({ groupId: `read-side-test-${randomUUID()}` });
    await consumer.connect();
    await consumer.subscribe({ topic: "audit.event.v1", fromBeginning: true });
    let seen: Record<string, any> | null = null;
    await consumer.run({
      eachMessage: async ({ message }) => {
        const e = JSON.parse(message.value!.toString());
        if (e?.producer === "read-models" && e?.data?.resource?.id === `fir:${F}`) seen = e;
      },
    });
    await waitFor(async () => seen, 60_000, "audit event on Kafka");
    await consumer.disconnect();
    expect(seen!.actor).toEqual({ sub: "user-officer.kafka", kind: "user" });
  }, 240_000);
});
