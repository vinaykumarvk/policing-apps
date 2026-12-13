// ADR-006 D-P7-1 (contract section 1): the telemetry preload. Side effects only. Every Node API image starts its
// service entry with it so the OpenTelemetry Node SDK is running before Fastify, pg, kafkajs or fetch are loaded:
//
//   node --import ./packages/api-core/dist/telemetry/register.js apps/<api>/dist/index.js
//   (platform-api: node --import ./dist/packages/api-core/src/telemetry/register.js dist/apps/platform-api/src/server.js)
//
// OTEL_EXPORTER_OTLP_ENDPOINT unset or empty: spans are created (W3C traceparent continued and propagated, trace_id /
// span_id in logs) but nothing is exported and no connection is attempted. A failure to start the SDK never stops the
// service: it is reported once and the service runs untraced.
import { flushOnSignals, startTelemetry } from "./sdk";

try {
  flushOnSignals(startTelemetry());
} catch (err) {
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "error",
    message: "telemetry: OpenTelemetry SDK did not start; the service runs without tracing",
    error: err instanceof Error ? err.message : String(err),
  }));
}
