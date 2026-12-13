// Oracle-owned: Jaeger query helpers shared by the Phase 7 trace probes (all-in-one 1.62 HTTP query API).
// A span is normalised to { id, parent, service, kind, name, tags } where kind is the OTel span kind in lower case
// (server, client, producer, consumer, internal) and parent is the CHILD_OF reference (or null).
import { randomBytes } from "node:crypto";

export const hex = (n) => randomBytes(n).toString("hex");
export const newTraceId = () => hex(16);
export const newSpanId = () => hex(8);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function normalise(trace) {
  const procs = trace?.processes ?? {};
  return (trace?.spans ?? []).map((s) => {
    const tags = Object.fromEntries((s.tags ?? []).map((t) => [t.key, t.value]));
    const ref = (s.references ?? []).find((r) => r.refType === "CHILD_OF") ?? (s.references ?? [])[0];
    return {
      id: s.spanID,
      parent: ref?.spanID ?? null,
      service: procs[s.processID]?.serviceName ?? "",
      kind: String(tags["span.kind"] ?? "internal").toLowerCase(),
      name: s.operationName,
      tags,
    };
  });
}

/** Polls GET /api/traces/<id> until `until(spans)` holds or the time runs out; returns the last spans seen. */
export async function waitTrace(base, traceId, until = (s) => s.length > 0, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs;
  let spans = [];
  while (Date.now() < end) {
    try {
      const r = await fetch(`${base.replace(/\/+$/, "")}/api/traces/${traceId}`);
      if (r.ok) spans = normalise((await r.json())?.data?.[0]);
    } catch { /* not up yet */ }
    if (until(spans)) return spans;
    await sleep(1500);
  }
  return spans;
}

export function ancestors(spans, span) {
  const byId = new Map(spans.map((s) => [s.id, s]));
  const out = [];
  let p = span?.parent;
  while (p && byId.has(p) && out.length < 64) { const s = byId.get(p); out.push(s); p = s.parent; }
  return out;
}
export const descends = (spans, child, ancestor) => !!child && !!ancestor && ancestors(spans, child).some((a) => a.id === ancestor.id);
export const find = (spans, pred) => spans.find(pred);
export const tag = (s, k) => s?.tags?.[k];
export const dest = (s) => tag(s, "messaging.destination.name") ?? tag(s, "messaging.destination");
export const brief = (spans) => spans.map((s) => `${s.service}:${s.kind}:${s.name}${s.parent ? "" : " (root)"}`).join(" | ").slice(0, 1500);

/** Exports one client span (the "shell" span) to an OTLP/HTTP JSON endpoint, as a browser shell would. */
export async function exportClientSpan(otlpBase, { traceId, spanId, service, name, startMs, endMs, attrs = {} }) {
  const ns = (ms) => String(BigInt(Math.round(ms)) * 1000000n);
  const body = {
    resourceSpans: [{
      resource: { attributes: [{ key: "service.name", value: { stringValue: service } }] },
      scopeSpans: [{
        scope: { name: "adr006-p7-oracle" },
        spans: [{
          traceId, spanId, name, kind: 3 /* CLIENT */, startTimeUnixNano: ns(startMs), endTimeUnixNano: ns(endMs),
          attributes: Object.entries(attrs).map(([key, v]) => ({ key, value: { stringValue: String(v) } })),
        }],
      }],
    }],
  };
  const r = await fetch(`${otlpBase.replace(/\/+$/, "")}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.status;
}

let fail = 0;
export const failed = () => fail;
export const ok = (m) => console.log(`  ok   ${m}`);
export const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
export const check = (cond, m, detail) => { if (cond) ok(m); else red(detail === undefined ? m : `${m} — ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 600)}`); return !!cond; };
