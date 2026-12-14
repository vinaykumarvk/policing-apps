// ADR-006 D-P7-9: the kafkajs instrumentation's PRODUCER / CONSUMER spans carry correlation_id from the envelope's
// correlation_id Kafka header (telemetry/sdk.ts kafkaCorrelationHook).
import { describe, expect, it } from "vitest";
import type { Span } from "@opentelemetry/api";
import { kafkaCorrelationHook } from "../telemetry/sdk";

function fakeSpan() {
  const attrs: Record<string, unknown> = {};
  const span = { setAttribute: (k: string, v: unknown) => { attrs[k] = v; return span; } } as unknown as Span;
  return { span, attrs };
}

describe("kafkaCorrelationHook", () => {
  it("sets correlation_id from a Buffer header (consumer side)", () => {
    const { span, attrs } = fakeSpan();
    kafkaCorrelationHook(span, { message: { headers: { correlation_id: Buffer.from("6f5c63346a135a6f55943441c909d693") } } });
    expect(attrs.correlation_id).toBe("6f5c63346a135a6f55943441c909d693");
  });

  it("sets correlation_id from a string header (producer side) and from the first of several", () => {
    const a = fakeSpan();
    kafkaCorrelationHook(a.span, { message: { headers: { correlation_id: "req-1234" } } });
    expect(a.attrs.correlation_id).toBe("req-1234");
    const b = fakeSpan();
    kafkaCorrelationHook(b.span, { message: { headers: { correlation_id: [Buffer.from("first-id"), "second"] } } });
    expect(b.attrs.correlation_id).toBe("first-id");
  });

  it("leaves the span untouched without the header", () => {
    for (const headers of [undefined, {}, { correlation_id: "" }, { correlation_id: undefined }]) {
      const { span, attrs } = fakeSpan();
      kafkaCorrelationHook(span, { message: { headers } });
      expect(attrs).toEqual({});
    }
  });
});
