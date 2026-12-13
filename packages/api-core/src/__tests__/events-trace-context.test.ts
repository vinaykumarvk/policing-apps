// ADR-006 D-P7-2 (p7-contract.md section 2): trace context through the outbox, the relay, the consumer base, the DLQ and
// the Pub/Sub push handler, under the real SDK start with an in-memory exporter. Memory transport + fake pg here; the
// Kafka + Postgres + Jaeger round trip is the P7-02 oracle probe.
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { SpanKind, trace, type SpanContext } from "@opentelemetry/api";
import { tracing } from "@opentelemetry/sdk-node";
import { startTelemetry } from "../telemetry/sdk";
import {
  buildEnvelope,
  createEventConsumer,
  createOutboxRelay,
  enqueueEvent,
  headersToStrings,
  memoryTransport,
  outboxDdl,
  registerPubSubPush,
  type PlatformEventEnvelope,
} from "../events";
import { fakePool, inTx, type FakePool } from "./events-fake-pg";
import { firArgs } from "./events-fixtures";

const exporter = new tracing.InMemorySpanExporter();
startTelemetry({ env: { OTEL_SERVICE_NAME: "api-core-events-test" }, spanProcessors: [new tracing.SimpleSpanProcessor(exporter)] });

const S = "unit_evt";
const TOPIC = "cctns.fir.v1";
const TP = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/;
const quiet = { warn() {}, error() {} };
const tracer = trace.getTracer("events-trace-test");
const asPool = (p: FakePool) => p as unknown as Pool;
const spans = () => exporter.getFinishedSpans();
const findSpan = (kind: SpanKind, eventId: string) => spans().find((s) => s.kind === kind && s.attributes["messaging.message.id"] === eventId);
/** SimpleSpanProcessor exports once the (async) resource detectors settle: wait for the span. */
async function spanOf(kind: SpanKind, eventId: string): Promise<tracing.ReadableSpan> {
  for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) {
    const s = findSpan(kind, eventId);
    if (s) return s;
  }
  throw new Error(`no ${SpanKind[kind]} span for ${eventId}`);
}
const parentId = (s: tracing.ReadableSpan | undefined) => s?.parentSpanContext?.spanId;

async function enqueueInSpan(p: FakePool, env: PlatformEventEnvelope): Promise<SpanContext> {
  return tracer.startActiveSpan("request", { kind: SpanKind.SERVER }, async (span) => {
    await inTx(p, (c) => enqueueEvent(c as never, env, { schema: S }));
    span.end();
    return span.spanContext();
  });
}

describe("outbox trace_context (D-P7-2)", () => {
  it("outboxDdl() declares trace_context jsonb, nullable, no default", () => {
    expect(outboxDdl(S)).toMatch(/^\s*trace_context jsonb NULL,$/m);
  });

  it("enqueueEvent stores the active traceparent; outside any span it stores NULL", async () => {
    const p = fakePool();
    const e1 = buildEnvelope(firArgs(970001));
    const sc = await enqueueInSpan(p, e1);
    await inTx(p, (c) => enqueueEvent(c as never, buildEnvelope(firArgs(970002)), { schema: S }));
    const [r1, r2] = p.store.outbox;
    expect(TP.exec(r1.trace_context?.traceparent ?? "")?.slice(1, 3)).toEqual([sc.traceId, sc.spanId]);
    expect(r2.trace_context).toBeNull();
  });
});

describe("relay → consumer header round trip (D-P7-2)", () => {
  it("PRODUCER span under the request; traceparent header of that span; CONSUMER span its child; chained enqueue stays in the trace", async () => {
    exporter.reset();
    const p = fakePool();
    const e1 = buildEnvelope(firArgs(971001));
    const req = await enqueueInSpan(p, e1);
    const t = memoryTransport({ system: "kafka" });
    expect(await createOutboxRelay({ pool: asPool(p), transport: t, schema: S }).sweep()).toEqual({ published: 1, failed: 0 });

    const prod = await spanOf(SpanKind.PRODUCER, e1.event_id);
    expect(prod.name).toBe(`publish ${TOPIC}`);
    expect(prod.spanContext().traceId).toBe(req.traceId);
    expect(parentId(prod)).toBe(req.spanId);
    expect(prod.attributes).toMatchObject({
      "messaging.system": "kafka", "messaging.destination.name": TOPIC, "messaging.message.id": e1.event_id, correlation_id: e1.correlation_id,
    });
    const msg = t.published[0];
    // the envelope headers are unchanged; traceparent is the PRODUCER span's
    expect(msg.headers).toMatchObject({ schema: TOPIC, producer: e1.producer, event_id: e1.event_id, correlation_id: e1.correlation_id });
    expect(TP.exec(msg.headers.traceparent)?.slice(1, 3)).toEqual([req.traceId, prod.spanContext().spanId]);

    let inHandler: SpanContext | undefined;
    const chained = buildEnvelope(firArgs(971002));
    const consumer = createEventConsumer({
      consumer: "unit-trace", pool: asPool(p), schema: S, dlq: memoryTransport(), logger: quiet,
      async handle(_env, client) {
        inHandler = trace.getActiveSpan()?.spanContext();
        await enqueueEvent(client, chained, { schema: S });
      },
    });
    expect(await consumer.handleMessage(msg.value, { topic: TOPIC, headers: msg.headers, messagingSystem: "kafka" })).toBe("processed");
    const cons = await spanOf(SpanKind.CONSUMER, e1.event_id);
    expect(cons.name).toBe(`process ${TOPIC}`);
    expect(cons.spanContext().traceId).toBe(req.traceId);
    expect(parentId(cons)).toBe(prod.spanContext().spanId);
    expect(cons.attributes).toMatchObject({ "messaging.system": "kafka", "messaging.destination.name": TOPIC, correlation_id: e1.correlation_id });
    expect(inHandler?.spanId).toBe(cons.spanContext().spanId);
    const row = p.store.outbox.find((r) => r.event_id === chained.event_id)!;
    expect(TP.exec(row.trace_context?.traceparent ?? "")?.slice(1, 3)).toEqual([req.traceId, cons.spanContext().spanId]);
  });

  it("a NULL trace_context row publishes in a new root PRODUCER span, and a message without traceparent is consumed in a new root", async () => {
    exporter.reset();
    const p = fakePool();
    const e = buildEnvelope(firArgs(972001));
    await inTx(p, (c) => enqueueEvent(c as never, e, { schema: S }));
    const t = memoryTransport();
    // a sweep running inside some other span (e.g. the /internal/outbox/sweep request) must not adopt the row
    const outer = await tracer.startActiveSpan("sweep-request", async (span) => {
      await createOutboxRelay({ pool: asPool(p), transport: t, schema: S }).sweep();
      span.end();
      return span.spanContext();
    });
    const prod = await spanOf(SpanKind.PRODUCER, e.event_id);
    expect(parentId(prod)).toBeUndefined();
    expect(prod.spanContext().traceId).not.toBe(outer.traceId);
    expect(prod.attributes["messaging.system"]).toBe("memory");
    expect(TP.exec(t.published[0].headers.traceparent)?.[1]).toBe(prod.spanContext().traceId);

    let seen: SpanContext | undefined;
    const consumer = createEventConsumer({ consumer: "unit-root", pool: asPool(p), schema: S, dlq: memoryTransport(), logger: quiet, async handle() { seen = trace.getActiveSpan()?.spanContext(); } });
    expect(await consumer.handleMessage(t.published[0].value, { topic: TOPIC, headers: { traceparent: "not-a-traceparent" } })).toBe("processed");
    const cons = await spanOf(SpanKind.CONSUMER, e.event_id);
    expect(parentId(cons)).toBeUndefined();
    expect(cons.spanContext().traceId).not.toBe(prod.spanContext().traceId);
    expect(seen?.spanId).toBe(cons.spanContext().spanId);
  });

  it("a failed publish marks the PRODUCER span as an error and leaves the row unpublished", async () => {
    exporter.reset();
    const p = fakePool();
    const e = buildEnvelope(firArgs(973001));
    await enqueueInSpan(p, e);
    const t = memoryTransport({ fail: new Error("broker down") });
    expect(await createOutboxRelay({ pool: asPool(p), transport: t, schema: S, logger: quiet }).sweep()).toEqual({ published: 0, failed: 1 });
    expect((await spanOf(SpanKind.PRODUCER, e.event_id)).status.code).toBe(2);
    expect(p.store.outbox[0].published_at).toBeNull();
  });
});

describe("DLQ and Pub/Sub push (D-P7-2)", () => {
  it("a dead-lettered message keeps traceparent / tracestate on <topic>.dlq", async () => {
    const p = fakePool();
    const dlq = memoryTransport();
    const consumer = createEventConsumer({
      consumer: "unit-dlq", pool: asPool(p), schema: S, dlq, maxAttempts: 1, logger: quiet, async handle() { throw new Error("poison"); },
    });
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const e = buildEnvelope(firArgs(974001));
    expect(await consumer.handleMessage(JSON.stringify(e), { topic: TOPIC, headers: { traceparent, tracestate: "unit=1" } })).toBe("dead-lettered");
    expect(dlq.published[0].topic).toBe(`${TOPIC}.dlq`);
    expect(dlq.published[0].headers).toMatchObject({ traceparent, tracestate: "unit=1", event_id: e.event_id, attempts: "1" });
    // an invalid envelope is dead-lettered with the headers too
    expect(await consumer.handleMessage("{not json", { topic: TOPIC, headers: { traceparent } })).toBe("dead-lettered");
    expect(dlq.published[1].headers.traceparent).toBe(traceparent);
  });

  it("registerPubSubPush passes the attributes: the handler continues the traceparent attribute", async () => {
    exporter.reset();
    const p = fakePool();
    let seen: SpanContext | undefined;
    const consumer = createEventConsumer({ consumer: "unit-push-trace", pool: asPool(p), schema: S, dlq: memoryTransport(), logger: quiet, async handle() { seen = trace.getActiveSpan()?.spanContext(); } });
    const app = Fastify({ logger: false });
    registerPubSubPush(app, consumer, { path: "/push", audience: "aud", logger: quiet, verifyToken: async () => ({}) });
    await app.ready();
    const traceId = "0af7651916cd43dd8448eb211c80319c";
    const e = buildEnvelope(firArgs(975001));
    const res = await app.inject({
      method: "POST", url: "/push", headers: { authorization: "Bearer t" },
      payload: { message: { data: Buffer.from(JSON.stringify(e)).toString("base64"), attributes: { schema: TOPIC, traceparent: `00-${traceId}-b7ad6b7169203331-01` } } },
    });
    expect(res.statusCode).toBe(204);
    expect(seen?.traceId).toBe(traceId);
    const cons = await spanOf(SpanKind.CONSUMER, e.event_id);
    expect(cons.attributes["messaging.system"]).toBe("gcp_pubsub");
    expect(parentId(cons)).toBe("b7ad6b7169203331");
    await app.close();
  });

  it("headersToStrings: Kafka Buffer / string / array header values", () => {
    expect(headersToStrings({ traceparent: Buffer.from("00-a-b-01"), schema: "x", multi: [Buffer.from("1"), "2"], none: undefined })).toEqual({
      traceparent: "00-a-b-01", schema: "x", multi: "1",
    });
  });
});
