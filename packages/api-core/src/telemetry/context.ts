// ADR-006 D-P7-1 (contract section 1): the trace-context helpers every service uses. They read the active OpenTelemetry
// context only, so they work with or without the preload (telemetry/register.ts): without a registered SDK there is no
// active span and they return nothing.
import { context, trace, isSpanContextValid, type Span, type TextMapSetter } from "@opentelemetry/api";
import { getRPCMetadata, RPCType, W3CTraceContextPropagator } from "@opentelemetry/core";

/** Span attribute carrying request.id (D-P2-7) on every inbound SERVER span. */
export const CORRELATION_ID_ATTRIBUTE = "correlation_id";
export const CORRELATION_ID_HEADER = "x-correlation-id";

// Set by the preload once the undici (fetch) instrumentation is active. A global symbol, because platform-api runs its
// own compiled copy of these sources next to the @puda/api-core package.
const FETCH_INSTRUMENTED = Symbol.for("puda.telemetry.fetch-instrumented");
type FlagHolder = { [FETCH_INSTRUMENTED]?: boolean };

export function markFetchInstrumented(on = true): void {
  (globalThis as FlagHolder)[FETCH_INSTRUMENTED] = on;
}
function fetchInstrumented(): boolean {
  return (globalThis as FlagHolder)[FETCH_INSTRUMENTED] === true;
}

const w3c = new W3CTraceContextPropagator();
const recordSetter: TextMapSetter<Record<string, string>> = { set: (carrier, key, value) => { carrier[key] = value; } };

/** traceparent / tracestate of the active context ({} when no valid span context is active). */
function activeTraceHeaders(): Record<string, string> {
  const out: Record<string, string> = {};
  w3c.inject(context.active(), out, recordSetter);
  return out;
}

/** The W3C traceparent of the active span, or undefined when no span is active. */
export function currentTraceparent(): string | undefined {
  return activeTraceHeaders().traceparent;
}

/** { trace_id, span_id } of the active span for log lines; {} outside a span. */
export function telemetryLogFields(): { trace_id?: string; span_id?: string } {
  const sc = trace.getSpanContext(context.active());
  if (!sc || !isSpanContextValid(sc)) return {};
  return { trace_id: sc.traceId, span_id: sc.spanId };
}

export interface TracedFetchOptions {
  /** Sent as X-Correlation-Id (normally the inbound request.id). */
  correlationId?: string;
}

/**
 * fetch with W3C trace context and the correlation id. It sends traceparent (and tracestate when present) of the active
 * context and X-Correlation-Id = opts.correlationId; the caller's own headers (Authorization included) stay as they are.
 * Under the preload the undici instrumentation records a CLIENT span per call and injects that span's traceparent (same
 * trace, parent = the active span), so tracedFetch adds none itself there: a second traceparent header would be joined
 * into an invalid value.
 */
export async function tracedFetch(input: string | URL | Request, init: RequestInit = {}, opts: TracedFetchOptions = {}): Promise<Response> {
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  if (!fetchInstrumented()) {
    for (const [k, v] of Object.entries(activeTraceHeaders())) if (!headers.has(k)) headers.set(k, v);
  }
  if (opts.correlationId && !headers.has(CORRELATION_ID_HEADER)) headers.set("X-Correlation-Id", opts.correlationId);
  return fetch(input, { ...init, headers });
}

/**
 * Marks the inbound SERVER span of the current request: attribute correlation_id = request.id, and (when the route is
 * known) the route template, which the http instrumentation turns into the span name "<METHOD> <route>" and http.route.
 */
export function annotateServerSpan(correlationId: string, route?: string): void {
  const active = context.active();
  const md = getRPCMetadata(active);
  const span: Span | undefined = (md?.type === RPCType.HTTP ? md.span : undefined) ?? trace.getSpan(active);
  if (md?.type === RPCType.HTTP && route) md.route = route;
  span?.setAttribute(CORRELATION_ID_ATTRIBUTE, correlationId);
}
