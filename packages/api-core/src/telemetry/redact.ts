// Spans never carry URL query strings: they hold credentials of outbound calls (?token=, ?key=) and officers' search
// text of inbound ones. The http and undici instrumentations record them and offer no complete switch, so every span is
// cleaned when it ends, before any exporter sees it. deploy/otel-collector/*.yaml applies the same rule again.
import type { Context } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";

const QUERY_KEYS = ["url.query"] as const;
const URL_KEYS = ["url.full", "http.url", "http.target"] as const;

/** The URL up to its query string or fragment, without user:password@. */
export function stripUrl(url: string): string {
  return url.replace(/[?#].*$/s, "").replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1");
}

export function redactSpanUrls(span: Pick<ReadableSpan, "attributes">): void {
  const a = span.attributes;
  for (const k of QUERY_KEYS) delete a[k];
  for (const k of URL_KEYS) if (typeof a[k] === "string") a[k] = stripUrl(a[k] as string);
}

/** Cleans each ended span, then hands it to `next`. */
export class UrlRedactingProcessor implements SpanProcessor {
  constructor(private readonly next: SpanProcessor) {}
  onStart(span: Span, ctx: Context): void { this.next.onStart(span, ctx); }
  onEnd(span: ReadableSpan): void { redactSpanUrls(span); this.next.onEnd(span); }
  forceFlush(): Promise<void> { return this.next.forceFlush(); }
  shutdown(): Promise<void> { return this.next.shutdown(); }
}
