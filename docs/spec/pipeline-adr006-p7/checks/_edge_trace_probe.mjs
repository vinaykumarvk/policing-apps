#!/usr/bin/env node
// Oracle-owned P7-03 probe of the edge trace contract (p7-contract.md section 3). Run by p7-03.sh against the real
// platform-web image whose upstreams all point at the echo stub (P6 _stub.mjs: answers with the headers it received).
//   JAEGER_URL=… node _edge_trace_probe.mjs traced <edge base>   EDGE_OTLP_GRPC_ENDPOINT set (spans to Jaeger)
//   node _edge_trace_probe.mjs bare <edge base>                   no endpoint: inbound traceparent passed through unchanged
import { check, red, failed, waitTrace, brief, newTraceId, newSpanId, tag } from "./_jaeger.mjs";

const [, , mode, base] = process.argv;
const TP = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/;
const PATH = "/api/dopams/v1/p7-trace-probe?x=1";
async function call(headers = {}) {
  const res = await fetch(base + PATH, { headers: { authorization: "Bearer oracle.token.value", ...headers }, signal: AbortSignal.timeout(10000) });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, up: json?.headers ?? {}, rid: res.headers.get("x-request-id") };
}

async function traced() {
  // 1. a valid inbound traceparent is continued
  const T = newTraceId(), S = newSpanId();
  let r = await call({ traceparent: `00-${T}-${S}-01`, "x-request-id": "client-supplied-id-0001" });
  check(r.json?.stub === true, "Bearer /api/dopams/ request reaches the upstream", r.status);
  const m = TP.exec(String(r.up.traceparent ?? ""));
  check(!!m && m[1] === T, "upstream traceparent keeps the inbound trace id", r.up.traceparent);
  check(!!m && m[2] !== S, "upstream traceparent's parent is the edge span, not the client span", r.up.traceparent);
  check(!!r.rid && r.rid !== "client-supplied-id-0001" && r.up["x-request-id"] === r.rid && r.up["x-correlation-id"] === r.rid,
    "D-P2-2 unchanged: upstream X-Request-Id / X-Correlation-ID = the edge $request_id = response X-Request-Id", { rid: r.rid, up: [r.up["x-request-id"], r.up["x-correlation-id"]] });
  const spans = await waitTrace(process.env.JAEGER_URL, T, (s) => s.some((x) => x.service === "platform-web"), 45000);
  const edge = spans.find((x) => x.service === "platform-web");
  check(!!edge, "the edge exports a span (service.name platform-web) to the OTLP gRPC endpoint", brief(spans));
  check(edge?.kind === "server" && edge.parent === S, "edge span is a SERVER span, child of the inbound client span", edge && { kind: edge.kind, parent: edge.parent });
  check(!!m && edge?.id === m[2], "the upstream's parent id is the edge span id", { edge: edge?.id, up: m?.[2] });
  check(tag(edge, "correlation_id") === r.rid, "edge span carries correlation_id = $request_id", edge?.tags);
  // 2. invalid inbound traceparent → replaced with a fresh valid one
  const bad = `00-${"z".repeat(32)}-${S}-01`;
  r = await call({ traceparent: bad });
  const m2 = TP.exec(String(r.up.traceparent ?? ""));
  check(!!m2 && r.up.traceparent !== bad && m2[1] !== "0".repeat(32), "an invalid inbound traceparent is replaced by a fresh valid one", r.up.traceparent);
  // 3. no inbound traceparent → a fresh one
  r = await call();
  const m3 = TP.exec(String(r.up.traceparent ?? ""));
  check(!!m3 && m3[1] !== T, "a request without traceparent gets a fresh trace at the edge", r.up.traceparent);
  // 4. no token → still 401 at the edge (the trace work did not open the mount)
  const res = await fetch(base + PATH, { signal: AbortSignal.timeout(10000) });
  check(res.status === 401, "without a token /api/dopams/ still answers 401 at the edge", res.status);
}

async function bare() {
  const T = newTraceId(), S = newSpanId();
  const r = await call({ traceparent: `00-${T}-${S}-01` });
  check(r.json?.stub === true, "edge without EDGE_OTLP_GRPC_ENDPOINT starts and proxies", r.status);
  check(r.up.traceparent === `00-${T}-${S}-01`, "without an endpoint the inbound traceparent passes through unchanged", r.up.traceparent);
  check(!!r.rid && r.up["x-request-id"] === r.rid, "D-P2-2 unchanged without an endpoint", r.rid);
}

({ traced, bare }[mode] ?? (async () => red(`usage: traced|bare <edge base>`)))()
  .catch((e) => red(`probe crashed: ${e?.stack ?? e}`)).finally(() => process.exit(failed()));
