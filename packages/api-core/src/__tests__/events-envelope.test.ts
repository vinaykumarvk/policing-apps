// ADR-006 D-P4-1: envelope builder/validator (delegating to the catalogue), outboxDdl, memoryTransport, transportFromEnv.
import { describe, expect, it } from "vitest";
import {
  buildEnvelope,
  dlqTopic,
  EventContractError,
  memoryTransport,
  orderingKeyOf,
  outboxDdl,
  transportFromEnv,
  validatePlatformEvent,
} from "../events";
import { firArgs, UUID } from "./events-fixtures";

describe("buildEnvelope / validatePlatformEvent", () => {
  it("builds a catalogue-valid envelope with a fresh uuid event_id per call", () => {
    const a = buildEnvelope(firArgs(900001));
    const b = buildEnvelope(firArgs(900001));
    expect(a.event_id).toMatch(UUID);
    expect(b.event_id).not.toBe(a.event_id);
    expect(a).toMatchObject({ schema: "cctns.fir.v1", producer: "case-fir", event_key: "900001:1", data_classification: "synthetic" });
    expect(Date.parse(a.occurred_at)).not.toBeNaN();
    expect(a).not.toHaveProperty("causation_id");
    expect(() => validatePlatformEvent("cctns.fir.v1", a)).not.toThrow();
  });

  it("carries causationId and a given occurredAt", () => {
    const cause = buildEnvelope(firArgs(900001));
    const e = buildEnvelope({ ...firArgs(900001, 2), causationId: cause.event_id, occurredAt: new Date("2026-12-11T00:00:00Z") });
    expect(e.causation_id).toBe(cause.event_id);
    expect(e.occurred_at).toBe("2026-12-11T00:00:00.000Z");
  });

  it("invalid payload -> EventContractError EVENT_CONTRACT_INVALID", () => {
    let err: unknown;
    try { buildEnvelope({ ...firArgs(900002), data: { fir_id: "x" } }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(EventContractError);
    expect((err as EventContractError).code).toBe("EVENT_CONTRACT_INVALID");
  });

  it("producer not bound to the topic, unknown topic and missing envelope fields are rejected", () => {
    expect(() => buildEnvelope({ ...firArgs(900003), producer: "dopams" })).toThrow(EventContractError);
    // A name outside events.json (not a topic literal: scripts/check-platform-catalogue.mjs scans those).
    const notInCatalogue = ["nope", "topic", "v1"].join(".");
    expect(() => buildEnvelope({ ...firArgs(900003), topic: notInCatalogue })).toThrow(EventContractError);
    const e = buildEnvelope(firArgs(900003));
    expect(() => validatePlatformEvent("cctns.fir.v1", { ...e, producer: undefined })).toThrow(/EVENT_CONTRACT|contract/);
    expect(() => validatePlatformEvent("audit.event.v1", e)).toThrow(EventContractError);
  });

  it("orderingKeyOf reads the catalogue key path as a string; dlqTopic is <topic>.dlq", () => {
    expect(orderingKeyOf("cctns.fir.v1", buildEnvelope(firArgs(910001)))).toBe("910001");
    expect(dlqTopic("cctns.fir.v1")).toBe("cctns.fir.v1.dlq");
  });
});

describe("outboxDdl", () => {
  it("creates event_outbox and event_consumed with the D-P4-1 columns, idempotently", () => {
    const ddl = outboxDdl("svc_events");
    expect(ddl).toMatch(/CREATE TABLE IF NOT EXISTS "svc_events"\.event_outbox/);
    expect(ddl).toMatch(/CREATE TABLE IF NOT EXISTS "svc_events"\.event_consumed/);
    for (const c of ["id bigserial PRIMARY KEY", "event_id uuid NOT NULL UNIQUE", "topic text", "event_key text", "ordering_key text", "envelope jsonb", "created_at", "published_at timestamptz NULL", "attempts int NOT NULL DEFAULT 0", "last_error text", "UNIQUE (topic, event_key)", "consumed_at", "PRIMARY KEY (consumer, topic, event_key)"]) {
      expect(ddl).toContain(c);
    }
    expect(ddl).not.toMatch(/CREATE (TABLE|INDEX) (?!IF NOT EXISTS)/);
  });

  it("refuses a schema name that is not a plain identifier", () => {
    expect(() => outboxDdl("x; DROP TABLE y")).toThrow(/invalid event schema/);
    expect(() => outboxDdl('a"b')).toThrow();
  });
});

describe("memoryTransport / transportFromEnv", () => {
  it("records published messages and injectable failures", async () => {
    const t = memoryTransport();
    await t.publish("cctns.fir.v1", [{ key: "1", orderingKey: "1", value: Buffer.from("{}"), headers: { a: "b" } }]);
    expect(t.published).toEqual([{ topic: "cctns.fir.v1", key: "1", orderingKey: "1", value: Buffer.from("{}"), headers: { a: "b" } }]);
    t.setFailure((_topic, m) => (m.key === "2" ? new Error("down") : undefined));
    await expect(t.publish("x", [{ key: "2", orderingKey: "2", value: Buffer.from(""), headers: {} }])).rejects.toThrow("down");
    t.setFailure(new Error("all down"));
    await expect(t.publish("x", [{ key: "1", orderingKey: "1", value: Buffer.from(""), headers: {} }])).rejects.toThrow("all down");
    t.setFailure(null);
    await t.ensureTopics(["a", "a.dlq"]);
    expect([...t.topics]).toEqual(["a", "a.dlq"]);
    expect(t.published).toHaveLength(1);
  });

  it("EVENT_TRANSPORT selects the transport; missing settings are fatal", async () => {
    expect(typeof transportFromEnv({ EVENT_TRANSPORT: "memory" }).publish).toBe("function");
    const k = transportFromEnv({ EVENT_TRANSPORT: "kafka", KAFKA_BROKERS: "127.0.0.1:1" });
    expect(typeof k.publish).toBe("function");
    await k.close();
    const p = transportFromEnv({ EVENT_TRANSPORT: "pubsub", PUBSUB_PROJECT_ID: "unit-test" });
    expect(typeof p.publish).toBe("function");
    await p.close();
    expect(() => transportFromEnv({ EVENT_TRANSPORT: "kafka" })).toThrow(/KAFKA_BROKERS/);
    expect(() => transportFromEnv({ EVENT_TRANSPORT: "pubsub" })).toThrow(/PUBSUB_PROJECT_ID/);
    expect(() => transportFromEnv({})).toThrow(/EVENT_TRANSPORT/);
    expect(() => transportFromEnv({ EVENT_TRANSPORT: "http" })).toThrow(/EVENT_TRANSPORT/);
  });
});
