#!/usr/bin/env node
// Oracle-owned P7-04 probe on the one-URL stack: a request through the edge with a known traceparent produces one
// trace in Jaeger with the edge and an API service. EDGE_URL JAEGER_URL ONE_URL_USER ONE_URL_PASSWORD ONE_URL_OTP.
import { check, red, failed, waitTrace, brief, newTraceId, newSpanId } from "./_jaeger.mjs";

const E = process.env;
const EDGE = E.EDGE_URL.replace(/\/+$/, "");
async function main() {
  const jar = new Map();
  const call = async (p, { method = "GET", body, headers = {} } = {}) => {
    const h = { accept: "application/json", ...headers };
    const ck = [...jar].map(([k, v]) => `${k}=${v}`).join("; "); if (ck) h.cookie = ck;
    if (body !== undefined) h["content-type"] = "application/json";
    const res = await fetch(EDGE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    for (const sc of res.headers.getSetCookie?.() ?? []) { const [pair] = sc.split(";"); const i = pair.indexOf("="); const v = pair.slice(i + 1); if (v) jar.set(pair.slice(0, i), v); else jar.delete(pair.slice(0, i)); }
    return { status: res.status, rid: res.headers.get("x-request-id"), text: await res.text() };
  };
  let r = await call("/api/v1/platform/auth/login", { method: "POST", body: { username: E.ONE_URL_USER, password: E.ONE_URL_PASSWORD, totp: E.ONE_URL_OTP } });
  check(r.status === 200, "platform sign-in at the edge", r.status); if (r.status !== 200) return;
  r = await call("/api/v1/platform/auth/token", { method: "POST", body: { audience: "dopams" } });
  check(r.status === 200, "dopams access cookie", r.status);
  const T = newTraceId(), S = newSpanId();
  r = await call("/api/dopams/v1/subjects?limit=1", { headers: { traceparent: `00-${T}-${S}-01` } });
  check(r.status > 0 && r.status < 500, "GET /api/dopams/v1/subjects through the edge answers (any non-5xx)", r.status);
  const spans = await waitTrace(E.JAEGER_URL, T, (s) => s.some((x) => x.service === "platform-web") && s.some((x) => x.service === "dopams-api" && x.kind === "server"), 60000);
  const edge = spans.find((x) => x.service === "platform-web");
  const api = spans.find((x) => x.service === "dopams-api" && x.kind === "server");
  check(!!edge && edge.parent === S, "trace has the platform-web edge span under the client's span", brief(spans));
  check(!!api, "trace has a dopams-api SERVER span (collector → Jaeger)", brief(spans));
  const byId = new Map(spans.map((s) => [s.id, s])); let p = api?.parent, up = false; while (p && byId.has(p)) { if (p === edge?.id) { up = true; break; } p = byId.get(p).parent; }
  check(up, "the dopams-api span descends from the edge span");
  check(api?.tags?.correlation_id === r.rid, "dopams-api span correlation_id = the edge X-Request-Id", { tag: api?.tags?.correlation_id, rid: r.rid });
  check(new Set(spans.map((s) => s.service)).size >= 2, `trace spans ≥ 2 services (${[...new Set(spans.map((s) => s.service))].join(", ")})`);
}
main().catch((e) => red(`probe crashed: ${e?.stack ?? e}`)).finally(() => process.exit(failed()));
