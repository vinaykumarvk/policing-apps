// ADR-006 D-P4-1: idempotent consumer base — processed / duplicate / dead-lettered, invalid envelopes, DLQ failure.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { buildEnvelope, createEventConsumer, memoryTransport, type EventTransport } from "../events";
import { fakePool, type FakePool } from "./events-fake-pg";
import { firArgs } from "./events-fixtures";

const S = "unit_evt";
const quiet = { warn() {}, error() {} };

function setup(mode: { fail: boolean } = { fail: false }, maxAttempts = 3) {
  const p: FakePool = fakePool();
  const dlq = memoryTransport();
  let calls = 0;
  const consumer = createEventConsumer({
    consumer: "unit-consumer", pool: p as unknown as Pool, schema: S, maxAttempts, dlq, retryDelayMs: 0, logger: quiet,
    async handle(envelope, client) {
      calls++;
      await client.query("SIDE_EFFECT", [envelope.event_key]);
      if (mode.fail) throw new Error("handler failure");
    },
  });
  return { p, dlq, consumer, calls: () => calls };
}

describe("createEventConsumer", () => {
  it("Buffer, string and object inputs: processed once, then duplicate without calling the handler", async () => {
    const { p, consumer, calls } = setup();
    const e = buildEnvelope(firArgs(930001));
    expect(await consumer.handleMessage(Buffer.from(JSON.stringify(e)))).toBe("processed");
    expect(await consumer.handleMessage(JSON.stringify({ ...e, event_id: randomUUID() }))).toBe("duplicate");
    expect(await consumer.handleMessage(e)).toBe("duplicate");
    expect(calls()).toBe(1);
    expect(p.store.side.get("930001:1")).toBe(1);
    expect(p.store.consumed).toEqual([expect.objectContaining({ consumer: "unit-consumer", topic: "cctns.fir.v1", event_key: "930001:1", event_id: e.event_id })]);
  });

  it("a throwing handler is retried maxAttempts times, rolled back, then dead-lettered to <topic>.dlq with error + attempts", async () => {
    const { p, dlq, consumer, calls } = setup({ fail: true }, 3);
    const e = buildEnvelope(firArgs(930002));
    expect(await consumer.handleMessage(e)).toBe("dead-lettered");
    expect(calls()).toBe(3);
    expect(p.store.side.has("930002:1")).toBe(false);
    expect(p.store.consumed).toHaveLength(0);
    expect(dlq.published).toHaveLength(1);
    const d = dlq.published[0];
    expect(d.topic).toBe("cctns.fir.v1.dlq");
    expect(d.key).toBe("930002");
    expect(d.headers).toMatchObject({ error: "handler failure", attempts: "3", event_id: e.event_id, schema: "cctns.fir.v1" });
    expect(JSON.parse(d.value.toString()).event_key).toBe("930002:1");
  });

  it("a handler that recovers on a retry is processed (one effect)", async () => {
    const p = fakePool();
    let n = 0;
    const c2 = createEventConsumer({
      consumer: "flaky", pool: p as unknown as Pool, schema: S, dlq: memoryTransport(), retryDelayMs: 0, logger: quiet,
      async handle(envelope, client) { await client.query("SIDE_EFFECT", [envelope.event_key]); if (++n < 3) throw new Error("transient"); },
    });
    expect(await c2.handleMessage(buildEnvelope(firArgs(930005)))).toBe("processed");
    expect(n).toBe(3);
    expect(p.store.side.get("930005:1")).toBe(1);
  });

  it("isRetryable false dead-letters at once (attempts = that attempt); retryDelay drives the backoff", async () => {
    const p = fakePool();
    const dlq = memoryTransport();
    const delays: number[] = [];
    let n = 0;
    const c = createEventConsumer({
      consumer: "classified", pool: p as unknown as Pool, schema: S, maxAttempts: 5, dlq, logger: quiet,
      retryDelay: (attempt) => (delays.push(attempt), 0),
      isRetryable: (e) => (e as Error).message !== "permanent",
      async handle() { n++; throw new Error(n < 2 ? "transient" : "permanent"); },
    });
    expect(await c.handleMessage(buildEnvelope(firArgs(930007)))).toBe("dead-lettered");
    expect(n).toBe(2);
    expect(delays).toEqual([1]);
    expect(dlq.published[0].headers).toMatchObject({ error: "permanent", attempts: "2" });
    expect(p.store.consumed).toHaveLength(0);
  });

  it("invalid envelopes are dead-lettered without calling the handler", async () => {
    const { dlq, consumer, calls } = setup();
    const e = buildEnvelope(firArgs(930003));
    expect(await consumer.handleMessage({ ...e, data: { fir_id: "bad" } })).toBe("dead-lettered");
    expect(await consumer.handleMessage("not json", { topic: "cctns.fir.v1" })).toBe("dead-lettered");
    expect(await consumer.handleMessage(Buffer.from(JSON.stringify(e)), { topic: "audit.event.v1" })).toBe("dead-lettered");
    expect(calls()).toBe(0);
    expect(dlq.published.map((m) => [m.topic, m.headers.attempts])).toEqual([["cctns.fir.v1.dlq", "0"], ["cctns.fir.v1.dlq", "0"], ["audit.event.v1.dlq", "0"]]);
    expect(dlq.published[1].value.toString()).toBe("not json");
  });

  it("a message with no determinable topic throws EVENT_CONTRACT_INVALID", async () => {
    const { consumer } = setup();
    await expect(consumer.handleMessage("not json")).rejects.toMatchObject({ code: "EVENT_CONTRACT_INVALID" });
  });

  it("a DLQ publish failure throws (the message is not acknowledged)", async () => {
    const p = fakePool();
    const badDlq: EventTransport = { async publish() { throw new Error("dlq down"); }, async ensureTopics() {}, async close() {} };
    const c = createEventConsumer({ consumer: "c2", pool: p as unknown as Pool, schema: S, maxAttempts: 1, dlq: badDlq, logger: quiet, async handle() { throw new Error("x"); } });
    await expect(c.handleMessage(buildEnvelope(firArgs(930004)))).rejects.toThrow("dlq down");
  });

  it("a database failure before the handler runs throws instead of dead-lettering", async () => {
    const { p, dlq, consumer, calls } = setup();
    p.connectError = new Error("db down");
    await expect(consumer.handleMessage(buildEnvelope(firArgs(930006)))).rejects.toThrow("db down");
    expect(calls()).toBe(0);
    expect(dlq.published).toHaveLength(0);
  });
});
