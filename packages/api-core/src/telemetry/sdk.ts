// ADR-006 D-P7-1 (contract section 1): starts the OpenTelemetry Node SDK. Called once by the preload
// (telemetry/register.ts) before the service's own modules load, so the http, undici (fetch), pg, kafkajs and pino
// instrumentations patch in time. Tests call startTelemetry with their own span processors.
//
// Environment:
//   OTEL_EXPORTER_OTLP_ENDPOINT  OTLP/HTTP base URL; /v1/traces is appended. Unset or empty: no exporter, no network.
//   OTEL_SERVICE_NAME            resource service.name (the deployable name).
//   OTEL_TRACES_SAMPLER(_ARG)    SDK default parentbased_always_on.
// Only traces are exported. The SDK would default metrics and logs to OTLP exporters (network attempts to localhost
// when no endpoint is set), so OTEL_METRICS_EXPORTER / OTEL_LOGS_EXPORTER default to "none" here unless set.
import type { Span } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor, NoopSpanProcessor, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { envDetector, hostDetector, processDetector } from "@opentelemetry/resources";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { KafkaJsInstrumentation } from "@opentelemetry/instrumentation-kafkajs";
import { PinoInstrumentation } from "@opentelemetry/instrumentation-pino";
import { markFetchInstrumented } from "./context";
import { UrlRedactingProcessor } from "./redact";

export interface TelemetryOptions {
  env?: NodeJS.ProcessEnv;
  /** Replaces the env-derived processors (tests: an in-memory exporter). */
  spanProcessors?: SpanProcessor[];
}

export interface TelemetryHandle {
  /** True when spans are exported over OTLP (OTEL_EXPORTER_OTLP_ENDPOINT set). */
  exporting: boolean;
  /** The OTLP traces URL, when exporting. */
  tracesUrl?: string;
  shutdown(): Promise<void>;
}

const STARTED = Symbol.for("puda.telemetry.handle");
type HandleHolder = { [STARTED]?: TelemetryHandle };
const SHUTDOWN_TIMEOUT_MS = 3000;

/** OTLP/HTTP traces URL for a base endpoint (OTel spec: <endpoint>/v1/traces); undefined when unset or empty. */
export function otlpTracesUrl(endpoint: string | undefined): string | undefined {
  const base = (endpoint ?? "").trim().replace(/\/+$/, "");
  return base ? `${base}/v1/traces` : undefined;
}

/**
 * D-P7-9: the kafkajs instrumentation's own PRODUCER / CONSUMER spans carry correlation_id too, read from the envelope's
 * `correlation_id` Kafka header (events/envelope.ts envelopeHeaders), like the api-core messaging spans.
 */
export function kafkaCorrelationHook(span: Span, info: { message: { headers?: Record<string, Buffer | string | (Buffer | string)[] | undefined> } }): void {
  let v = info.message?.headers?.correlation_id;
  if (Array.isArray(v)) v = v[0];
  const id = v === undefined ? "" : Buffer.isBuffer(v) ? v.toString("utf8") : String(v);
  if (id) span.setAttribute("correlation_id", id);
}

export function startTelemetry(opts: TelemetryOptions = {}): TelemetryHandle {
  const holder = globalThis as HandleHolder;
  if (holder[STARTED]) return holder[STARTED];
  const env = opts.env ?? process.env;
  for (const k of ["OTEL_METRICS_EXPORTER", "OTEL_LOGS_EXPORTER"] as const) if (!process.env[k]) process.env[k] = "none";

  const tracesUrl = otlpTracesUrl(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  // Without an endpoint spans are still created (trace ids in logs, traceparent continued and propagated), never sent.
  const spanProcessors = opts.spanProcessors
    ?? (tracesUrl ? [new BatchSpanProcessor(new OTLPTraceExporter({ url: tracesUrl }))] : [new NoopSpanProcessor()]);
  const serviceName = (env.OTEL_SERVICE_NAME ?? "").trim();

  const sdk = new NodeSDK({
    ...(serviceName ? { serviceName } : {}),
    spanProcessors: spanProcessors.map((p) => new UrlRedactingProcessor(p)),
    textMapPropagator: new W3CTraceContextPropagator(),
    resourceDetectors: [envDetector, processDetector, hostDetector],
    instrumentations: [
      new HttpInstrumentation(),
      new UndiciInstrumentation(),
      new PgInstrumentation(),
      new KafkaJsInstrumentation({ producerHook: kafkaCorrelationHook, consumerHook: kafkaCorrelationHook }),
      new PinoInstrumentation({ disableLogSending: true }),
    ],
  });
  sdk.start();
  markFetchInstrumented();

  let stopping: Promise<void> | undefined;
  const handle: TelemetryHandle = {
    exporting: !!tracesUrl && !opts.spanProcessors,
    ...(tracesUrl ? { tracesUrl } : {}),
    shutdown: () => (stopping ??= Promise.race([
      sdk.shutdown().catch(() => undefined),
      new Promise<void>((r) => setTimeout(r, SHUTDOWN_TIMEOUT_MS).unref()),
    ])),
  };
  holder[STARTED] = handle;
  return handle;
}

/**
 * Flush spans on SIGTERM / SIGINT. When the service registered its own handler, it owns the exit; otherwise the signal
 * is re-raised after the flush so the process ends as it did before the preload.
 */
export function flushOnSignals(handle: TelemetryHandle): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      const serviceHandles = process.listenerCount(signal) > 0;
      void handle.shutdown().finally(() => { if (!serviceHandles) process.kill(process.pid, signal); });
    });
  }
}
