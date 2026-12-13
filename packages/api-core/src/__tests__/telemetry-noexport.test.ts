// ADR-006 D-P7-1 (contract section 1): OTEL_EXPORTER_OTLP_ENDPOINT unset or empty → no exporter. The SDK still starts
// (spans with ids, trace ids in logs, X-Correlation-Id echo), metrics and logs exporters stay off, and the process makes
// no network connection of its own.
import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { trace } from "@opentelemetry/api";
import { otlpTracesUrl, startTelemetry } from "../telemetry/sdk";

describe("otlpTracesUrl", () => {
  it("appends /v1/traces to the base endpoint; unset or blank means none", () => {
    expect(otlpTracesUrl("http://collector:4318")).toBe("http://collector:4318/v1/traces");
    expect(otlpTracesUrl("http://collector:4318/")).toBe("http://collector:4318/v1/traces");
    expect(otlpTracesUrl(undefined)).toBeUndefined();
    expect(otlpTracesUrl("")).toBeUndefined();
    expect(otlpTracesUrl("   ")).toBeUndefined();
  });
});

describe("no-exporter mode", () => {
  it("starts without an exporter, makes no connection, and requests still work and echo X-Correlation-Id", async () => {
    delete process.env.OTEL_METRICS_EXPORTER;
    delete process.env.OTEL_LOGS_EXPORTER;
    const connectSpy = vi.spyOn(net.Socket.prototype, "connect");
    const handle = startTelemetry({ env: { OTEL_SERVICE_NAME: "noexport-test", OTEL_EXPORTER_OTLP_ENDPOINT: "" } });
    expect(handle.exporting).toBe(false);
    expect(handle.tracesUrl).toBeUndefined();
    expect(process.env.OTEL_METRICS_EXPORTER).toBe("none");
    expect(process.env.OTEL_LOGS_EXPORTER).toBe("none");

    const { default: Fastify } = await import("fastify");
    const { requestIdOptions, registerRequestIdEcho } = await import("../request-id");
    const { telemetryLogFields } = await import("../telemetry/context");
    const app = Fastify({ logger: false, ...requestIdOptions });
    registerRequestIdEcho(app);
    app.get("/health", async () => ({ ok: true }));
    const r = await app.inject({ method: "GET", url: "/health", headers: { "x-correlation-id": "kitcorr-0123456789abcdef01234567" } });
    expect(r.statusCode).toBe(200);
    expect(r.headers["x-correlation-id"]).toBe("kitcorr-0123456789abcdef01234567");

    // Spans still exist (ids for logs and propagation), they are just never exported.
    const fields = trace.getTracer("t").startActiveSpan("work", (span) => { const f = telemetryLogFields(); span.end(); return f; });
    expect(fields.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(fields.span_id).toMatch(/^[0-9a-f]{16}$/);

    await new Promise((res) => setTimeout(res, 300));
    await handle.shutdown();
    expect(connectSpy).not.toHaveBeenCalled();
    connectSpy.mockRestore();
    await app.close();
  });
});
