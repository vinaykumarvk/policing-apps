// Oracle-owned P7-02 probe of trace context through events (p7-contract.md section 2), using the real api-core event
// code on a throwaway Postgres, a real Kafka and Jaeger. Run by p7-02.sh under the telemetry preload:
//   PG_URL KAFKA_BROKERS JAEGER_URL OTEL_EXPORTER_OTLP_ENDPOINT OTEL_SERVICE_NAME \
//   node --import packages/api-core/dist/telemetry/register.js _event_trace_probe.mjs
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { check, red, failed, waitTrace, descends, dest, tag, brief, sleep, newTraceId, newSpanId } from "./_jaeger.mjs";

const ROOT = process.cwd();
const req = createRequire(`${ROOT}/packages/api-core/package.json`);
const E = process.env;
const SCHEMA = "p7probe";
const TOPIC = "audit.event.v1";
const TP = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/;

async function main() {
  const api = req("@opentelemetry/api");
  const { Pool } = req("pg");
  const core = await import(pathToFileURL(`${ROOT}/packages/api-core/dist/index.js`).href);
  const tracer = api.trace.getTracer("adr006-p7-oracle");
  const pool = new Pool({ connectionString: E.PG_URL, max: 6 });
  const ddl = core.outboxDdl(SCHEMA);
  check(/trace_context\s+jsonb/i.test(ddl), "outboxDdl() includes trace_context jsonb");
  await pool.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
  await pool.query(ddl);
  const col = (await pool.query(`SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema=$1 AND table_name='event_outbox' AND column_name='trace_context'`, [SCHEMA])).rows[0];
  check(col?.data_type === "jsonb" && col.is_nullable === "YES" && col.column_default === null, "event_outbox.trace_context is nullable jsonb with no default", col);

  const corr = `kitcorr-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const env = (c = corr) => core.buildAuditEnvelope({ producer: "read-models", tenant: "ap", defaultNodes: ["ap"] },
    { auditId: randomUUID(), action: "query.run", outcome: "success", resourceType: "case", resourceId: null, correlationId: c });
  const enqueue = async (e) => { const c = await pool.connect(); try { await c.query("BEGIN"); await core.enqueueEvent(c, e, { schema: SCHEMA }); await c.query("COMMIT"); } finally { c.release(); } };

  // 1. one row inside an active span, one outside any span
  const e1 = env(), e2 = env();
  let root;
  await tracer.startActiveSpan("p7-request", { kind: api.SpanKind.SERVER }, async (span) => { root = span.spanContext(); await enqueue(e1); span.end(); });
  await enqueue(e2);
  const tc = async (id) => (await pool.query(`SELECT trace_context FROM ${SCHEMA}.event_outbox WHERE event_id=$1`, [id])).rows[0]?.trace_context;
  const t1 = await tc(e1.event_id), t2 = await tc(e2.event_id);
  check(TP.exec(t1?.traceparent ?? "")?.[1] === root.traceId, "enqueueEvent stores the active traceparent in trace_context", t1);
  check(t2 === null, "a row enqueued with no active span has trace_context NULL", t2);

  // 2. relay over Kafka; 3. api-core Kafka consumer
  const seen = new Map();
  const handled = new Map();
  let e3;
  const consumer = core.createEventConsumer({
    consumer: `p7-probe-${process.pid}`, pool, schema: SCHEMA, dlq: core.memoryTransport(),
    handle: async (envelope, client) => {
      const sc = api.trace.getActiveSpan()?.spanContext();
      handled.set(envelope.event_id, sc ? { traceId: sc.traceId, spanId: sc.spanId } : null);
      if (envelope.event_id === e1.event_id) { e3 = env(); await core.enqueueEvent(client, e3, { schema: SCHEMA }); }
    },
  });
  const relay = core.createOutboxRelay({ pool, schema: SCHEMA, transport: core.kafkaTransport({ brokers: E.KAFKA_BROKERS.split(","), clientId: `p7-probe-relay-${process.pid}` }) });
  const r = await relay.sweep();
  check(r.published >= 2 && r.failed === 0, `relay published both rows to Kafka (${JSON.stringify(r)})`);
  const run = await core.runKafkaConsumer(consumer, { brokers: E.KAFKA_BROKERS.split(","), groupId: `p7-probe-${process.pid}`, topics: [TOPIC], fromBeginning: true });
  const end = Date.now() + 60000;
  while (Date.now() < end && !(handled.has(e1.event_id) && handled.has(e2.event_id))) await sleep(500);
  await run.stop();
  const h1 = handled.get(e1.event_id), h2 = handled.get(e2.event_id);
  check(h1?.traceId === root.traceId, "the Kafka consumer's handler runs in the producing request's trace", { h1, root: root.traceId });
  check(!!h2 && h2.traceId !== root.traceId && /^[0-9a-f]{32}$/.test(h2.traceId), "a row without trace_context is consumed in a fresh root trace (no error)", h2);
  const t3 = e3 ? await tc(e3.event_id) : undefined;
  check(TP.exec(t3?.traceparent ?? "")?.[1] === root.traceId, "an event enqueued inside the handler keeps the same trace (chained hop)", t3);

  // Span shape in Jaeger
  const spans = await waitTrace(E.JAEGER_URL, root.traceId, (s) => s.some((x) => x.kind === "consumer"), 60000);
  const req0 = spans.find((s) => s.name === "p7-request");
  const prod = spans.find((s) => s.kind === "producer" && dest(s) === TOPIC && tag(s, "messaging.message.id") === e1.event_id);
  const cons = spans.find((s) => s.kind === "consumer" && dest(s) === TOPIC && tag(s, "messaging.message.id") === e1.event_id);
  check(!!prod && prod.name === `publish ${TOPIC}` && descends(spans, prod, req0), `PRODUCER span "publish ${TOPIC}" under the request span`, brief(spans));
  check(prod && tag(prod, "messaging.system") === "kafka" && tag(prod, "correlation_id") === e1.correlation_id, "PRODUCER span: messaging.system=kafka, correlation_id = envelope.correlation_id", prod?.tags);
  check(!!cons && cons.name === `process ${TOPIC}` && descends(spans, cons, prod), `CONSUMER span "process ${TOPIC}" descends from the PRODUCER span`, brief(spans));
  check(cons && tag(cons, "messaging.system") === "kafka" && tag(cons, "correlation_id") === e1.correlation_id, "CONSUMER span: messaging.system=kafka, correlation_id = envelope.correlation_id", cons?.tags);
  check(!!cons && (h1?.spanId === cons.id || descends(spans, spans.find((s) => s.id === h1?.spanId), cons)), "the handler runs inside the CONSUMER span");

  // 4. DLQ keeps the trace headers
  const dlq = core.memoryTransport();
  const bad = core.createEventConsumer({ consumer: `p7-probe-dlq-${process.pid}`, pool, schema: SCHEMA, dlq, maxAttempts: 1, isRetryable: () => false, handle: async () => { throw new Error("oracle: poison"); } });
  const e4 = env(); const tid4 = newTraceId();
  const tp4 = `00-${tid4}-${newSpanId()}-01`;
  const out4 = await bad.handleMessage(Buffer.from(JSON.stringify(e4)), { topic: TOPIC, headers: { traceparent: tp4, tracestate: "oracle=1" } });
  const dm = (dlq.published ?? []).find((m) => m.topic === `${TOPIC}.dlq`);
  check(out4 === "dead-lettered" && TP.exec(dm?.headers?.traceparent ?? "")?.[1] === tid4 && dm?.headers?.tracestate === "oracle=1", "a dead-lettered message keeps traceparent / tracestate on <topic>.dlq", { out4, headers: dm?.headers });

  // 5. Pub/Sub push passes the attributes as headers
  const Fastify = req("fastify");
  const app = Fastify();
  const pushed = new Map();
  const pc = core.createEventConsumer({ consumer: `p7-probe-push-${process.pid}`, pool, schema: SCHEMA, dlq: core.memoryTransport(),
    handle: async (envelope) => { pushed.set(envelope.event_id, api.trace.getActiveSpan()?.spanContext()?.traceId); } });
  core.registerPubSubPush(app, pc, { path: "/push", audience: "oracle", verifyToken: async () => ({ email: "oracle@invalid", email_verified: true }) });
  const e5 = env(); const tid5 = newTraceId();
  const res = await app.inject({ method: "POST", url: "/push", headers: { authorization: "Bearer oracle" },
    payload: { message: { data: Buffer.from(JSON.stringify(e5)).toString("base64"), attributes: { schema: TOPIC, traceparent: `00-${tid5}-${newSpanId()}-01` } } } });
  check(res.statusCode === 204 && pushed.get(e5.event_id) === tid5, "Pub/Sub push: the handler continues the traceparent attribute", { status: res.statusCode, got: pushed.get(e5.event_id), want: tid5 });
  await app.close();
  await pool.end();
}
main().catch((e) => red(`probe crashed: ${e?.stack ?? e}`)).finally(() => process.exit(failed()));
