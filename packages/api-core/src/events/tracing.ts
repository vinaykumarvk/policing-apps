// ADR-006 D-P7-2 (p7-contract.md section 2): W3C trace context through the event backbone. The outbox stores the
// enqueuing context ({ traceparent, tracestate? } or NULL), the relay publishes each row in a PRODUCER span whose
// traceparent / tracestate travel as Kafka headers or Pub/Sub attributes, and the consumer base runs the handler in a
// CONSUMER span that continues them. Uses the W3C propagator directly (not the global one), so the stored and sent
// values do not depend on which propagator a service registered; without a registered SDK nothing is recorded and
// nothing extra is stored or sent.
import {
  context,
  trace,
  isSpanContextValid,
  ROOT_CONTEXT,
  SpanStatusCode,
  type Attributes,
  type Context,
  type SpanKind,
  type TextMapGetter,
  type TextMapSetter,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";

export const TRACEPARENT_HEADER = "traceparent";
export const TRACESTATE_HEADER = "tracestate";

/** The event_outbox.trace_context value. */
export interface StoredTraceContext {
  traceparent: string;
  tracestate?: string;
}

const w3c = new W3CTraceContextPropagator();
const setter: TextMapSetter<Record<string, string>> = { set: (carrier, key, value) => { carrier[key] = value; } };
const getter: TextMapGetter<Record<string, unknown>> = {
  keys: (carrier) => Object.keys(carrier),
  get: (carrier, key) => {
    const v = carrier[key] ?? carrier[Object.keys(carrier).find((k) => k.toLowerCase() === key) ?? ""];
    return typeof v === "string" ? v : undefined;
  },
};

/** traceparent (and tracestate when present) of `ctx`; {} when it holds no valid span context. */
export function traceHeadersOf(ctx: Context = context.active()): Record<string, string> {
  const out: Record<string, string> = {};
  w3c.inject(ctx, out, setter);
  return out;
}

/** The active context as stored in event_outbox.trace_context, or null when no span is active. */
export function captureTraceContext(ctx: Context = context.active()): StoredTraceContext | null {
  const h = traceHeadersOf(ctx);
  if (!h[TRACEPARENT_HEADER]) return null;
  return h[TRACESTATE_HEADER] ? { traceparent: h[TRACEPARENT_HEADER], tracestate: h[TRACESTATE_HEADER] } : { traceparent: h[TRACEPARENT_HEADER] };
}

/**
 * The parent context carried by a stored trace_context, message headers or Pub/Sub attributes: a valid traceparent
 * (with its tracestate) on ROOT_CONTEXT, otherwise ROOT_CONTEXT itself, so the span started from it is a new root.
 */
export function parentContextOf(carrier: Record<string, unknown> | StoredTraceContext | null | undefined): Context {
  if (!carrier || typeof carrier !== "object") return ROOT_CONTEXT;
  const ctx = w3c.extract(ROOT_CONTEXT, carrier as Record<string, unknown>, getter);
  const sc = trace.getSpanContext(ctx);
  return sc && isSpanContextValid(sc) ? ctx : ROOT_CONTEXT;
}

/** Kafka message headers (Buffer | string | arrays of them) as strings; the first value of a repeated header wins. */
export function headersToStrings(headers: Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, raw] of Object.entries(headers)) {
    const v = Array.isArray(raw) ? raw[0] : raw;
    if (typeof v === "string") out[k] = v;
    else if (Buffer.isBuffer(v)) out[k] = v.toString("utf8");
  }
  return out;
}

const tracer = () => trace.getTracer("@puda/api-core/events");

/** Messaging span attributes; undefined values are left out. */
export function messagingAttributes(a: { system?: string; destination: string; messageId?: unknown; correlationId?: unknown }): Attributes {
  const out: Attributes = { "messaging.destination.name": a.destination };
  if (a.system) out["messaging.system"] = a.system;
  if (typeof a.messageId === "string") out["messaging.message.id"] = a.messageId;
  if (typeof a.correlationId === "string") out.correlation_id = a.correlationId;
  return out;
}

/**
 * Runs fn inside a span of `kind` named `name` whose parent is `parent` (not the active context), with that span
 * active. A throw marks the span as an error and propagates.
 */
export async function withMessagingSpan<T>(kind: SpanKind, name: string, parent: Context, attributes: Attributes, fn: () => Promise<T>): Promise<T> {
  const span = tracer().startSpan(name, { kind, attributes }, parent);
  try {
    return await context.with(trace.setSpan(parent, span), fn);
  } catch (e) {
    span.recordException(e as Error);
    span.setStatus({ code: SpanStatusCode.ERROR, message: String((e as Error)?.message ?? e).slice(0, 500) });
    throw e;
  } finally {
    span.end();
  }
}
