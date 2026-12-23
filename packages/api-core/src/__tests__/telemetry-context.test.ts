// ADR-006 D-P7-1 (contract section 1): the trace-context helpers without the preload (no fetch instrumentation), on a
// plain tracer provider: currentTraceparent, telemetryLogFields, the api-core logger fields and tracedFetch's own
// traceparent / tracestate injection.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { context, trace, TraceFlags } from "@opentelemetry/api";
import { TraceState } from "@opentelemetry/core";
import { node } from "@opentelemetry/sdk-node";
import { currentTraceparent, telemetryLogFields, tracedFetch } from "../telemetry/context";
import { logInfo } from "../logging/logger";

const provider = new node.NodeTracerProvider();
provider.register();
const tracer = trace.getTracer("ctx-test");
const TP = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;

const seen: IncomingHttpHeaders[] = [];
const srv = createServer((q, s) => { seen.push(q.headers); s.end("ok"); });
let url = "";
beforeAll(async () => { await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r)); url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/x`; });
afterAll(() => { srv.close(); });

describe("outside any span", () => {
  it("currentTraceparent is undefined, telemetryLogFields is empty, tracedFetch sends no traceparent", async () => {
    expect(currentTraceparent()).toBeUndefined();
    expect(telemetryLogFields()).toEqual({});
    await tracedFetch(url);
    expect(seen.at(-1)!.traceparent).toBeUndefined();
    expect(seen.at(-1)!["x-correlation-id"]).toBeUndefined();
  });
});

describe("inside an active span", () => {
  it("currentTraceparent / telemetryLogFields / logInfo give the active ids", () => {
    tracer.startActiveSpan("s", (span) => {
      const { traceId, spanId } = span.spanContext();
      expect(currentTraceparent()).toBe(`00-${traceId}-${spanId}-01`);
      expect(telemetryLogFields()).toEqual({ trace_id: traceId, span_id: spanId });
      const spy = vi.spyOn(console, "log").mockImplementation(() => {});
      logInfo("X", { a: 1 });
      const line = JSON.parse(String(spy.mock.calls[0][0]));
      spy.mockRestore();
      expect(line).toMatchObject({ message: "X", trace_id: traceId, span_id: spanId, a: 1 });
      span.end();
    });
  });

  it("tracedFetch injects traceparent and tracestate, sets X-Correlation-Id, keeps the caller's headers", async () => {
    const parent = trace.setSpanContext(context.active(), {
      traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", traceFlags: TraceFlags.SAMPLED, isRemote: true,
      traceState: new TraceState("vendor=abc"),
    });
    await context.with(parent, () => tracer.startActiveSpan("call", async (span) => {
      await tracedFetch(url, { method: "POST", body: "{}", headers: { authorization: "Basic Y2xpZW50OnNlY3JldA==", "content-type": "application/json" } }, { correlationId: "corr-12345678" });
      span.end();
    }));
    const h = seen.at(-1)!;
    expect(TP.exec(String(h.traceparent))?.[1]).toBe("0af7651916cd43dd8448eb211c80319c");
    expect(h.tracestate).toBe("vendor=abc");
    expect(h["x-correlation-id"]).toBe("corr-12345678");
    expect(h.authorization).toBe("Basic Y2xpZW50OnNlY3JldA==");
    expect(h["content-type"]).toBe("application/json");
  });

  it("a traceparent or X-Correlation-Id the caller set itself is left as it is", async () => {
    const own = "00-11111111111111111111111111111111-2222222222222222-01";
    await tracer.startActiveSpan("call", async (span) => {
      await tracedFetch(url, { headers: { traceparent: own, "X-Correlation-Id": "callers-own-id" } }, { correlationId: "other-12345678" });
      span.end();
    });
    expect(seen.at(-1)!.traceparent).toBe(own);
    expect(seen.at(-1)!["x-correlation-id"]).toBe("callers-own-id");
  });
});
