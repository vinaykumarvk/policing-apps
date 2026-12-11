// ADR-006 D-P4-1: enqueueEvent in the caller's transaction and the outbox relay (order, per-key hold on failure, retry).
import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { buildEnvelope, createOutboxRelay, enqueueEvent, memoryTransport, type EventTransport } from "../events";
import { buildObservationEnvelope, createFingerprinter } from "../entity";
import { fakePool, inTx, type FakePool } from "./events-fake-pg";
import { firArgs } from "./events-fixtures";

const S = "unit_evt";
const asPool = (p: FakePool) => p as unknown as Pool;
const enqueue = (p: FakePool, id: number, ver = 1) => inTx(p, (c) => enqueueEvent(c as never, buildEnvelope(firArgs(id, ver)), { schema: S }));

describe("enqueueEvent", () => {
  it("writes only when the caller commits; same (topic, event_key) is stored once", async () => {
    const p = fakePool();
    await inTx(p, (c) => enqueueEvent(c as never, buildEnvelope(firArgs(910001)), { schema: S }), false);
    expect(p.store.outbox).toHaveLength(0);
    expect(await enqueue(p, 910001)).toBe(true);
    expect(await enqueue(p, 910001)).toBe(false);
    expect(p.store.outbox).toHaveLength(1);
    expect(p.store.outbox[0]).toMatchObject({ topic: "cctns.fir.v1", event_key: "910001:1", ordering_key: "910001", published_at: null, attempts: 0 });
  });

  it("refuses an envelope the catalogue rejects (nothing written)", async () => {
    const p = fakePool();
    const bad = { ...buildEnvelope(firArgs(910002)), producer: "dopams" };
    await expect(inTx(p, (c) => enqueueEvent(c as never, bad as never, { schema: S }))).rejects.toMatchObject({ code: "EVENT_CONTRACT_INVALID" });
    expect(p.store.outbox).toHaveLength(0);
  });
});

describe("createOutboxRelay: entity.observed.v1 wire order (D-P5-1)", () => {
  it("publishes data.fingerprints in the chassis key order even after jsonb reordered the stored envelope", async () => {
    const p = fakePool();
    const fp = createFingerprinter({ key: "k".repeat(40), keyId: "unit-k1" });
    const env = buildObservationEnvelope({
      producer: "case-fir", sourceRef: { service: "case-fir", record_id: "person:1" }, recordVersion: 7, status: "active",
      fingerprints: fp.fingerprints({ phones: ["9876543210"], name: "Unit Person", age: 41 }), keyId: fp.keyId,
      scope: { tenant: "ap-police", nodes: ["ps:1"] }, correlationId: "a".repeat(32), actor: { sub: "case-fir", kind: "service" },
    });
    await inTx(p, (c) => enqueueEvent(c as never, env, { schema: S }));
    // what Postgres jsonb hands back: shorter keys first
    const stored = p.store.outbox[0].envelope as { data: { fingerprints: Record<string, unknown> } };
    const f = stored.data.fingerprints;
    stored.data.fingerprints = { phone: f.phone, handle: f.handle, age_band: f.age_band, name_key: f.name_key, national_id: f.national_id };
    const t = memoryTransport();
    expect(await createOutboxRelay({ pool: asPool(p), transport: t, schema: S }).sweep()).toEqual({ published: 1, failed: 0 });
    const wire = JSON.parse(t.published[0].value.toString());
    expect(Object.keys(wire.data.fingerprints)).toEqual(["phone", "national_id", "handle", "name_key", "age_band"]);
    expect(JSON.stringify(wire.data.fingerprints)).toBe(JSON.stringify(env.data.fingerprints));
  });
});

describe("createOutboxRelay", () => {
  it("publishes in id order with key = ordering key and the envelope headers", async () => {
    const p = fakePool();
    for (const [id, v] of [[920001, 1], [920002, 1], [920001, 2]]) await enqueue(p, id, v);
    const t = memoryTransport();
    const relay = createOutboxRelay({ pool: asPool(p), transport: t, schema: S });
    expect(await relay.sweep()).toEqual({ published: 3, failed: 0 });
    expect(t.published.map((m) => JSON.parse(m.value.toString()).event_key)).toEqual(["920001:1", "920002:1", "920001:2"]);
    const m = t.published[0];
    const env = JSON.parse(m.value.toString());
    expect(m).toMatchObject({ topic: "cctns.fir.v1", key: "920001", orderingKey: "920001" });
    expect(m.headers).toEqual({ schema: "cctns.fir.v1", producer: "case-fir", event_id: env.event_id, correlation_id: env.correlation_id });
    expect(p.store.outbox.every((r) => r.published_at !== null)).toBe(true);
    expect(await relay.sweep()).toEqual({ published: 0, failed: 0 });
  });

  it("a transport error holds the failing row and the later rows of its key; other keys still publish; recovery keeps order", async () => {
    const p = fakePool();
    for (const [id, v] of [[920001, 1], [920001, 2], [920002, 1]]) await enqueue(p, id, v);
    const t = memoryTransport({ fail: (_topic, m) => (m.orderingKey === "920001" ? new Error("transport down") : undefined) });
    const relay = createOutboxRelay({ pool: asPool(p), transport: t, schema: S, logger: { warn() {}, error() {} } });
    expect(await relay.sweep()).toEqual({ published: 1, failed: 1 });
    const [a, b, c] = p.store.outbox;
    expect(a).toMatchObject({ published_at: null, attempts: 1, last_error: "transport down" });
    expect(b).toMatchObject({ published_at: null, attempts: 0 });
    expect(c.published_at).not.toBeNull();
    t.setFailure(null);
    expect(await relay.sweep()).toEqual({ published: 2, failed: 0 });
    expect(t.published.filter((m) => m.orderingKey === "920001").map((m) => JSON.parse(m.value.toString()).event_key)).toEqual(["920001:1", "920001:2"]);
  });

  it("a row at maxAttempts is no longer retried and keeps holding its key", async () => {
    const p = fakePool();
    for (const [id, v] of [[920001, 1], [920001, 2], [920002, 1]]) await enqueue(p, id, v);
    const t = memoryTransport({ fail: (_topic, m) => (m.orderingKey === "920001" ? "down" : undefined) });
    const errors: string[] = [];
    const relay = createOutboxRelay({ pool: asPool(p), transport: t, schema: S, maxAttempts: 2, logger: { warn() {}, error: (m) => errors.push(m) } });
    await relay.sweep();
    await relay.sweep();
    expect(p.store.outbox[0].attempts).toBe(2);
    expect(errors).toContain("event.outbox.publish_failed");
    t.setFailure(null);
    expect(await relay.sweep()).toEqual({ published: 0, failed: 0 });
    expect(p.store.outbox[0].attempts).toBe(2);
    expect(p.store.outbox[1].published_at).toBeNull();
  });

  it("batchSize bounds one sweep; kick() drains the backlog; start/stop run on an interval", async () => {
    const p = fakePool();
    for (let i = 0; i < 5; i++) await enqueue(p, 930000 + i);
    const t = memoryTransport();
    const relay = createOutboxRelay({ pool: asPool(p), transport: t, schema: S, batchSize: 2, intervalMs: 20 });
    expect(await relay.sweep()).toEqual({ published: 2, failed: 0 });
    relay.kick();
    relay.kick(); // coalesces with the sweep in flight
    for (let i = 0; i < 50 && t.published.length < 5; i++) await new Promise((r) => setTimeout(r, 10));
    expect(t.published).toHaveLength(5);
    await enqueue(p, 930010);
    relay.start();
    for (let i = 0; i < 50 && t.published.length < 6; i++) await new Promise((r) => setTimeout(r, 10));
    await relay.stop();
    expect(t.published).toHaveLength(6);
  });

  it("a failing sweep (database) rolls back and rejects", async () => {
    const p = fakePool();
    p.connectError = new Error("db down");
    const relay = createOutboxRelay({ pool: asPool(p), transport: memoryTransport() as EventTransport, schema: S });
    await expect(relay.sweep()).rejects.toThrow("db down");
  });
});
