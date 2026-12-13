// Oracle-owned P7-01 probe of the api-core telemetry contract (p7-contract.md section 1). Run by p7-01.sh under the
// preload exactly as the images run it:
//   node --import packages/api-core/dist/telemetry/register.js _otel_probe.mjs export    (OTEL_EXPORTER_OTLP_ENDPOINT, JAEGER_URL set)
//   node --import packages/api-core/dist/telemetry/register.js _otel_probe.mjs noexport  (no endpoint)
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { check, red, failed, waitTrace, sleep } from "./_jaeger.mjs";

const ROOT = process.cwd();
const req = createRequire(`${ROOT}/packages/api-core/package.json`);
const mode = process.argv[2];
const PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/;

async function main() {
  let api, core;
  try { api = req("@opentelemetry/api"); } catch (e) { red(`@opentelemetry/api not resolvable from packages/api-core: ${e.message}`); return; }
  try { core = await import(pathToFileURL(`${ROOT}/packages/api-core/dist/index.js`).href); } catch (e) { red(`api-core dist does not load under the preload: ${e.message}`); return; }
  for (const f of ["tracedFetch", "currentTraceparent", "telemetryLogFields"]) check(typeof core[f] === "function", `@puda/api-core exports ${f}()`);
  if (failed()) return;

  const seen = [];
  const srv = createServer((q, s) => { seen.push(q.headers); s.writeHead(200, { "content-type": "application/json" }); s.end("{}"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/capture`;
  const corr = `kitcorr-${"a1b2c3d4e5f6a7b8c9d0e1f2"}`;
  const tracer = api.trace.getTracer("adr006-p7-oracle");
  let ids;
  await tracer.startActiveSpan("p7-probe-root", { kind: api.SpanKind.SERVER }, async (span) => {
    ids = span.spanContext();
    const tp = core.currentTraceparent();
    if (mode === "export") check(PATTERN.test(tp ?? "") && tp.includes(ids.traceId) && tp.includes(ids.spanId), "currentTraceparent() is the active span's traceparent", tp);
    const lf = core.telemetryLogFields();
    if (mode === "export") check(lf?.trace_id === ids.traceId && lf?.span_id === ids.spanId, "telemetryLogFields() gives the active trace_id and span_id", lf);
    const r = await core.tracedFetch(url, { headers: { authorization: "Bearer oracle-caller-token", "x-oracle": "1" } }, { correlationId: corr });
    check(r.status === 200, "tracedFetch returns the Response");
    span.end();
  });
  const h = seen[0] ?? {};
  check(h.authorization === "Bearer oracle-caller-token" && h["x-oracle"] === "1", "tracedFetch keeps the caller's own headers (Authorization untouched)", h);
  check(String(h["x-correlation-id"] ?? "") === corr, "tracedFetch sends X-Correlation-Id = opts.correlationId", h["x-correlation-id"]);
  const m = PATTERN.exec(String(h.traceparent ?? ""));
  if (mode === "export") {
    check(!!m && m[1] === ids.traceId, "tracedFetch propagates the active trace id in traceparent", h.traceparent);
    const spans = await waitTrace(process.env.JAEGER_URL, ids.traceId, (s) => s.some((x) => x.name === "p7-probe-root"), 45000);
    const root = spans.find((x) => x.name === "p7-probe-root");
    check(!!root, "spans are exported over OTLP to the endpoint (root span found in Jaeger)", spans.length);
    check(root?.service === process.env.OTEL_SERVICE_NAME, `service.name = OTEL_SERVICE_NAME (${process.env.OTEL_SERVICE_NAME})`, root?.service);
    check(spans.some((x) => x.kind === "client" && x.parent === root?.id), "the outbound call is a CLIENT span under the active span", spans.map((x) => `${x.kind}:${x.name}`));
  } else {
    check(!process.env.OTEL_EXPORTER_OTLP_ENDPOINT, "probe ran without OTEL_EXPORTER_OTLP_ENDPOINT");
    check(true, "the preload starts and the service code runs with no exporter configured");
  }
  srv.close();
  await sleep(200);
}
main().catch((e) => red(`probe crashed: ${e?.stack ?? e}`)).finally(() => process.exit(failed()));
