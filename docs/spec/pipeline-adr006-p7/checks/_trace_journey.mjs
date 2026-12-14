#!/usr/bin/env node
// Oracle-owned P7-09 exit journey (D-P7-9): one trace from the shell to a Kafka consumer. The oracle acts as the shell.
//   EDGE_URL JAEGER_URL OTLP_HTTP_URL ONE_URL_USER ONE_URL_PASSWORD ONE_URL_OTP [LABEL] node _trace_journey.mjs
// 1. sign in once at the edge; 2. POST /api/dopams/v1/subjects with traceparent 00-T-S-01 (S = the shell span, exported
// to the collector as service platform-shell); 3. wait until entity-registry resolves dopams subject:<id>;
// 4. the trace T in Jaeger: platform-shell → platform-web SERVER → dopams-api SERVER → event_outbox insert →
// PRODUCER entity.observed.v1 → entity-registry-api CONSUMER; correlation_id = the edge X-Request-Id.
import { randomBytes } from "node:crypto";
import { check, red, failed, waitTrace, descends, dest, tag, brief, exportClientSpan, newTraceId, newSpanId, sleep } from "./_jaeger.mjs";

const E = process.env;
const L = E.LABEL ? `[${E.LABEL}] ` : "";
const EDGE = E.EDGE_URL.replace(/\/+$/, "");
const TOPIC = "entity.observed.v1";
async function until(fn, ms = 120000, step = 2000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn().catch(() => null); if (v) return v; await sleep(step); } return null; }

async function main() {
  const jar = new Map();
  const call = async (p, { method = "GET", body, headers = {} } = {}) => {
    const h = { accept: "application/json", ...headers };
    const ck = [...jar].map(([k, v]) => `${k}=${v}`).join("; "); if (ck) h.cookie = ck;
    if (body !== undefined) h["content-type"] = "application/json";
    const res = await fetch(EDGE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    for (const sc of res.headers.getSetCookie?.() ?? []) { const [pair] = sc.split(";"); const i = pair.indexOf("="); const v = pair.slice(i + 1); if (v) jar.set(pair.slice(0, i), v); else jar.delete(pair.slice(0, i)); }
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, rid: res.headers.get("x-request-id"), json, text };
  };
  let r = await call("/api/v1/platform/auth/login", { method: "POST", body: { username: E.ONE_URL_USER, password: E.ONE_URL_PASSWORD, totp: E.ONE_URL_OTP } });
  if (!check(r.status === 200, `${L}platform sign-in at the edge (once)`, r.status)) return;
  for (const aud of ["dopams", "entity-registry"]) { r = await call("/api/v1/platform/auth/token", { method: "POST", body: { audience: aud } }); check(r.status === 200, `${L}access cookie for ${aud}`, r.status); }

  // The shell's user action: one span S in trace T, its traceparent on the request.
  const T = newTraceId(), S = newSpanId();
  const mobile = `9${String(Date.now()).slice(-9)}`; const sfx = randomBytes(3).toString("hex");
  const t0 = Date.now();
  r = await call("/api/dopams/v1/subjects", { method: "POST", headers: { traceparent: `00-${T}-${S}-01` }, body: { fullName: `Oracle Trace ${sfx}`, mobileNumbers: [mobile] } });
  const t1 = Date.now();
  const sj = r.json ?? {}; const subjectId = sj.subject?.subject_id ?? sj.subject_id ?? sj.subject?.id ?? sj.id;
  if (!check(r.status === 201 && !!subjectId, `${L}shell: POST /api/dopams/v1/subjects through the edge → 201`, r.text.slice(0, 200))) return;
  const rid = r.rid;
  check(/^[A-Za-z0-9-]{8,64}$/.test(rid ?? ""), `${L}edge returned X-Request-Id`, rid);
  const st = await exportClientSpan(E.OTLP_HTTP_URL, { traceId: T, spanId: S, service: "platform-shell", name: "create subject", startMs: t0, endMs: t1, attrs: { "http.request.method": "POST" } });
  check(st >= 200 && st < 300, `${L}shell span exported to the collector (OTLP/HTTP ${st})`);

  // The consumer did its work.
  const ent = await until(async () => { const x = await call(`/api/entity-registry/v1/entities/by-source/dopams/${encodeURIComponent(`subject:${subjectId}`)}`); return x.status === 200 ? x.json : null; }, 180000, 3000);
  check(!!ent?.entity_id, `${L}entity-registry consumed entity.observed.v1 and resolves dopams subject:${subjectId}`);

  // One trace, shell to Kafka consumer.
  // Wait for every service's spans, not just the consumer: each exports on its own batch schedule, and on the first
  // request after startup the consumer's spans can land before dopams-api's (operator amendment, P7-09).
  const want = (s) => s.some((x) => x.service === "entity-registry-api" && x.kind === "consumer" && dest(x) === TOPIC)
    && s.some((x) => x.service === "dopams-api" && x.kind === "server")
    && s.some((x) => x.service === "dopams-api" && x.kind === "producer" && dest(x) === TOPIC);
  const spans = await waitTrace(E.JAEGER_URL, T, want, 120000);
  const shell = spans.find((x) => x.id === S && x.service === "platform-shell");
  const edge = spans.find((x) => x.service === "platform-web" && x.kind === "server");
  const api = spans.find((x) => x.service === "dopams-api" && x.kind === "server");
  const ins = spans.find((x) => x.service === "dopams-api" && /postgres/i.test(String(tag(x, "db.system") ?? "")) && /event_outbox/i.test(String(tag(x, "db.statement") ?? tag(x, "db.query.text") ?? x.name)));
  const prod = spans.find((x) => x.service === "dopams-api" && x.kind === "producer" && dest(x) === TOPIC);
  const cons = spans.find((x) => x.service === "entity-registry-api" && x.kind === "consumer" && dest(x) === TOPIC);
  check(!!shell, `${L}trace has the platform-shell span`, brief(spans));
  check(!!edge && edge.parent === S, `${L}platform-web edge SERVER span is the shell span's child`, edge && { parent: edge.parent, S });
  check(!!api && descends(spans, api, edge), `${L}dopams-api SERVER span below the edge span`, brief(spans));
  check(!!ins && descends(spans, ins, api), `${L}dopams-api postgresql span inserting into event_outbox below the request`, brief(spans));
  check(!!prod && descends(spans, prod, api), `${L}dopams-api PRODUCER span for ${TOPIC} in the same trace, under the request`, brief(spans));
  check(!!cons && descends(spans, cons, prod), `${L}entity-registry-api CONSUMER span for ${TOPIC} descends from the PRODUCER span`, brief(spans));
  check(tag(api, "correlation_id") === rid && tag(cons, "correlation_id") === rid, `${L}correlation_id = the edge X-Request-Id on the dopams-api SERVER and the CONSUMER span`, { api: tag(api, "correlation_id"), cons: tag(cons, "correlation_id"), rid });
  check(tag(cons, "messaging.system") === "kafka", `${L}the consumer read from Kafka (messaging.system=kafka)`, tag(cons, "messaging.system"));
  check(new Set(spans.map((s) => s.service)).size >= 4, `${L}${spans.length} spans across ${[...new Set(spans.map((s) => s.service))].join(", ")}`);
}
main().catch((e) => red(`${L}journey crashed: ${e?.stack ?? e}`)).finally(() => process.exit(failed()));
