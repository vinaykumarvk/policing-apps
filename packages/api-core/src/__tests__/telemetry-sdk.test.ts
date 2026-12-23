// ADR-006 D-P7-1 (contract section 1) under the real SDK start (telemetry/sdk.ts, as the preload runs it) with an
// in-memory exporter: inbound W3C traceparent continued by a SERVER span carrying correlation_id = request.id, replies
// echo X-Correlation-Id, log lines carry trace_id / span_id, tracedFetch propagates traceparent + X-Correlation-Id with
// the outbound call as a CLIENT span under the active span.
import { createRequire } from "node:module";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { connect } from "node:net";
import { Writable } from "node:stream";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SpanKind, trace } from "@opentelemetry/api";
import { tracing } from "@opentelemetry/sdk-node";
import { startTelemetry } from "../telemetry/sdk";

const exporter = new tracing.InMemorySpanExporter();
startTelemetry({ env: { OTEL_SERVICE_NAME: "api-core-test" }, spanProcessors: [new tracing.SimpleSpanProcessor(exporter)] });
// The instrumentations patch on the next require of each module (the preload runs before any service module loads).
createRequire(import.meta.url)("node:http");

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_ID = "00f067aa0ba902b7";
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/;
const CORR = "kitcorr-0123456789abcdef01234567";

/** A raw HTTP/1.1 GET over net (uninstrumented, so the test's own client adds no trace headers). */
function rawGet(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1");
    let data = "";
    sock.on("data", (c) => { data += String(c); });
    sock.on("error", reject);
    sock.on("end", () => {
      const [head, ...rest] = data.split("\r\n\r\n");
      const [statusLine, ...lines] = head.split("\r\n");
      const h: Record<string, string> = {};
      for (const l of lines) { const i = l.indexOf(":"); h[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim(); }
      resolve({ status: Number(statusLine.split(" ")[1]), headers: h, body: rest.join("\r\n\r\n") });
    });
    const hdrs = Object.entries({ host: "127.0.0.1", connection: "close", ...headers }).map(([k, v]) => `${k}: ${v}\r\n`).join("");
    sock.write(`GET ${path} HTTP/1.1\r\n${hdrs}\r\n`);
  });
}

const waitFor = async <T>(fn: () => T | undefined, ms = 3000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v !== undefined) return v; if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 20)); }
};

let app: any;
let port = 0;
const pinoLines: Record<string, unknown>[] = [];
let capture: Server;
let captureUrl = "";
const seen: IncomingHttpHeaders[] = [];
let core: typeof import("../index");

beforeAll(async () => {
  // Loaded after the SDK started, as under the preload.
  const { default: Fastify } = await import("fastify");
  const { requestIdOptions, registerRequestIdEcho } = await import("../request-id");
  core = await import("../index");
  const stream = new Writable({ write(chunk, _e, cb) { for (const l of String(chunk).split("\n")) if (l) pinoLines.push(JSON.parse(l)); cb(); } });
  app = Fastify({ logger: { stream }, ...requestIdOptions });
  registerRequestIdEcho(app);
  app.get("/api/v1/items/:id", async (request: any) => {
    request.log.info({ marker: "pino-in-request" }, "in request");
    core.logInfo("LOG_IN_REQUEST", { marker: "api-core-in-request" });
    return { id: request.id };
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
  capture = createServer((q, s) => { seen.push(q.headers); s.writeHead(200, { "content-type": "application/json" }); s.end("{}"); });
  await new Promise<void>((r) => capture.listen(0, "127.0.0.1", r));
  captureUrl = `http://127.0.0.1:${(capture.address() as AddressInfo).port}/capture`;
});
afterAll(async () => { await app?.close(); capture?.close(); });

const serverSpanFor = (traceId: string) => waitFor(() => exporter.getFinishedSpans().find((s) => s.kind === SpanKind.SERVER && s.spanContext().traceId === traceId && s.attributes.correlation_id !== undefined));

describe("inbound requests (SERVER span per request)", () => {
  it("continues a valid inbound traceparent and carries correlation_id = request.id (from X-Correlation-Id)", async () => {
    const r = await rawGet(port, "/api/v1/items/7", { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01`, "x-correlation-id": CORR });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).id).toBe(CORR);
    expect(r.headers["x-correlation-id"]).toBe(CORR);
    expect(r.headers["x-request-id"]).toBe(CORR);
    const span = await serverSpanFor(TRACE_ID);
    expect(span.parentSpanContext?.spanId).toBe(PARENT_ID);
    expect(span.attributes.correlation_id).toBe(CORR);
    expect(span.name).toBe("GET /api/v1/items/:id");
    expect(span.resource.attributes["service.name"]).toBe("api-core-test");
  });

  it("starts a new trace for an invalid traceparent, and X-Request-Id wins over X-Correlation-Id", async () => {
    exporter.reset();
    const rid = "edge-request-0001";
    const r = await rawGet(port, "/api/v1/items/8", { traceparent: "00-00000000000000000000000000000000-00f067aa0ba902b7-01", "x-request-id": rid, "x-correlation-id": CORR });
    expect(r.headers["x-request-id"]).toBe(rid);
    expect(r.headers["x-correlation-id"]).toBe(rid);
    const span = await waitFor(() => exporter.getFinishedSpans().find((s) => s.kind === SpanKind.SERVER && s.attributes.correlation_id === rid));
    expect(span.spanContext().traceId).not.toBe("00000000000000000000000000000000");
    expect(span.parentSpanContext).toBeUndefined();
  });

  it("log lines written inside the request carry trace_id and span_id (api-core logger and Fastify's pino)", async () => {
    const spy = vi.spyOn(console, "log");
    const traceId = "aaaabbbbccccddddeeeeffff00001111";
    await rawGet(port, "/api/v1/items/9", { traceparent: `00-${traceId}-${PARENT_ID}-01` });
    const span = await serverSpanFor(traceId);
    const lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("api-core-in-request")).map((l) => JSON.parse(l));
    spy.mockRestore();
    expect(lines.length).toBe(1);
    expect(lines[0].trace_id).toBe(traceId);
    expect(lines[0].span_id).toBe(span.spanContext().spanId);
    const pino = pinoLines.find((l) => l.marker === "pino-in-request" && l.trace_id === traceId);
    expect(pino?.span_id).toBe(span.spanContext().spanId);
  });
});

describe("query strings never reach an exporter", () => {
  it("strips them from SERVER and CLIENT spans (search text, tokens)", async () => {
    exporter.reset();
    const traceId = "99990000999900009999000099990000";
    await rawGet(port, "/api/v1/items/10?q=secret-name&phone=9999999999", { traceparent: `00-${traceId}-${PARENT_ID}-01` });
    await serverSpanFor(traceId);
    await fetch(`${captureUrl}?token=secret-token`);
    const client = await waitFor(() => exporter.getFinishedSpans().find((s) => s.kind === SpanKind.CLIENT && String(s.attributes["url.full"] ?? s.attributes["http.url"]).endsWith("/capture")));
    expect(client.attributes["url.query"]).toBeUndefined();
    const all = JSON.stringify(exporter.getFinishedSpans().map((s) => [s.name, s.attributes, s.events]));
    for (const secret of ["secret-name", "9999999999", "secret-token"]) expect(all).not.toContain(secret);
  });
});

describe("tracedFetch under the SDK", () => {
  it("propagates the active trace in one traceparent, sends X-Correlation-Id, keeps Authorization; the call is a CLIENT span under the active span", async () => {
    exporter.reset();
    const tracer = trace.getTracer("api-core-test");
    let traceId = "";
    let rootId = "";
    await tracer.startActiveSpan("root", async (span) => {
      traceId = span.spanContext().traceId;
      rootId = span.spanContext().spanId;
      expect(core.currentTraceparent()).toBe(`00-${traceId}-${rootId}-01`);
      const res = await core.tracedFetch(captureUrl, { headers: { authorization: "Bearer test-caller-token" } }, { correlationId: CORR });
      expect(res.status).toBe(200);
      span.end();
    });
    const h = seen.at(-1)!;
    expect(h.authorization).toBe("Bearer test-caller-token");
    expect(h["x-correlation-id"]).toBe(CORR);
    const m = TRACEPARENT_RE.exec(String(h.traceparent));
    expect(m?.[1]).toBe(traceId);
    const client = await waitFor(() => exporter.getFinishedSpans().find((s) => s.kind === SpanKind.CLIENT && s.spanContext().traceId === traceId));
    expect(client.parentSpanContext?.spanId).toBe(rootId);
    expect(m?.[2]).toBe(client.spanContext().spanId);
  });
});
