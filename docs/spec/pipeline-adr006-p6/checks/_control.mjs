// ADR-006 P6 oracle control service (oracle-owned; never edited by a phase agent). A tiny platform-conformant service
// with zero dependencies. VIOLATE=<CF-ID>/<variant> breaks exactly one contract rule, so the P6-01 oracle can prove the
// conformance kit (checks/kit-contract.md) passes a conformant service and fails each violation on its own check only.
// Env: PORT, DATABASE_URL, PLATFORM_TOKEN_JWKS_URL, PLATFORM_TOKEN_AUDIENCE, PUBSUB_EMULATOR_HOST, PUBSUB_PROJECT_ID,
//      OTEL_EXPORTER_OTLP_ENDPOINT, OTLP_ENCODING (protobuf|json), VIOLATE.
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";

const env = process.env;
const V = env.VIOLATE || "none";
const AUD = env.PLATFORM_TOKEN_AUDIENCE || "iqw";
const PRODUCER = "iqw";
const CORR_RE = /^[A-Za-z0-9-]{16,64}$/;
const ITEMS = [
  { id: "i-state", node: "ap" },
  { id: "i-district", node: "ap.d01" },
  { id: "i-station", node: "ap.d01.s011" },
  { id: "i-station2", node: "ap.d01.s012" },
  { id: "i-prefix", node: "ap.d011.s111" },
  { id: "i-other", node: "ap.d02.s021" },
];
const b64u = (b) => Buffer.from(b).toString("base64url");
const within = (node, scopes) =>
  scopes.some((p) => (V === "CF-SCOPE/prefix" ? node.startsWith(p) : node === p || node.startsWith(p + ".")));

// ---------------------------------------------------------------- tokens
let jwks = null;
async function keys(force) {
  if (!jwks || force) {
    const r = await fetch(env.PLATFORM_TOKEN_JWKS_URL);
    jwks = (await r.json()).keys || [];
  }
  return jwks;
}
async function verify(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  let h, p;
  try { h = JSON.parse(Buffer.from(parts[0], "base64url")); p = JSON.parse(Buffer.from(parts[1], "base64url")); } catch { return null; }
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = Buffer.from(parts[2], "base64url");
  if (h.alg === "none") { if (V !== "CF-TOKEN/alg-none") return null; }
  else if (h.alg === "HS256") {
    if (V !== "CF-TOKEN/hs256") return null;
    const k = (await keys()).find((x) => x.kid === h.kid) || (await keys())[0];
    if (!k) return null;
    const mac = crypto.createHmac("sha256", Buffer.from(k.x, "base64url")).update(signed).digest();
    if (mac.length !== sig.length || !crypto.timingSafeEqual(mac, sig)) return null;
  } else if (h.alg === "EdDSA" && typeof h.kid === "string") {
    if (V !== "CF-TOKEN/sig") {
      let k = (await keys()).find((x) => x.kid === h.kid);
      if (!k) k = (await keys(true)).find((x) => x.kid === h.kid);
      if (!k) return null;
      const pub = crypto.createPublicKey({ key: { kty: k.kty, crv: k.crv, x: k.x }, format: "jwk" });
      if (!crypto.verify(null, signed, pub, sig)) return null;
    }
  } else return null;
  if (V !== "CF-TOKEN/typ" && h.typ !== "at+jwt") return null;
  if (V !== "CF-TOKEN/iss" && p.iss !== "platform-api") return null;
  if (V !== "CF-TOKEN/aud" && (typeof p.aud !== "string" || p.aud !== AUD)) return null;
  const now = Math.floor(Date.now() / 1000);
  if (V !== "CF-TOKEN/exp") {
    if (typeof p.exp !== "number" || p.exp + 30 < now) return null;
    if (typeof p.nbf === "number" && p.nbf - 30 > now) return null;
    if (typeof p.iat !== "number" || p.iat > now + 30 || p.iat < now - 330) return null;
  }
  if (!Array.isArray(p.roles) || !p.scope || !Array.isArray(p.scope.nodes) || typeof p.scope.tenant !== "string") return null;
  return p;
}

// ---------------------------------------------------------------- telemetry
function varint(n) { const out = []; let v = BigInt(n); while (v > 127n) { out.push(Number((v & 127n) | 128n)); v >>= 7n; } out.push(Number(v)); return Buffer.from(out); }
const tag = (f, w) => varint((f << 3) | w);
const ld = (f, buf) => Buffer.concat([tag(f, 2), varint(buf.length), buf]);
const fx64 = (f, big) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(big); return Buffer.concat([tag(f, 1), b]); };
function spanProtobuf(s) {
  const span = Buffer.concat([ld(1, s.traceId), ld(2, s.spanId), ...(s.parent ? [ld(4, s.parent)] : []), ld(5, Buffer.from(s.name)),
    tag(6, 0), varint(2), fx64(7, s.start), fx64(8, s.end)]);
  const scope = ld(1, ld(1, Buffer.from("control")));
  const kv = ld(1, Buffer.concat([ld(1, Buffer.from("service.name")), ld(2, ld(1, Buffer.from("conformance-control")))]));
  return ld(1, Buffer.concat([ld(1, kv), ld(2, Buffer.concat([scope, ld(2, span)]))]));
}
function spanJson(s) {
  return JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "conformance-control" } }] },
    scopeSpans: [{ scope: { name: "control" }, spans: [{ traceId: s.traceId.toString("hex"), spanId: s.spanId.toString("hex"),
      ...(s.parent ? { parentSpanId: s.parent.toString("hex") } : {}), name: s.name, kind: 2,
      startTimeUnixNano: String(s.start), endTimeUnixNano: String(s.end) }] }] }] });
}
function exportSpan(traceparent, name, start) {
  const ep = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!ep) return;
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(traceparent || "");
  const s = { traceId: m && V !== "CF-TRACE/span" ? Buffer.from(m[1], "hex") : crypto.randomBytes(16), spanId: crypto.randomBytes(8),
    parent: m && V !== "CF-TRACE/span" ? Buffer.from(m[2], "hex") : null, name, start, end: BigInt(Date.now()) * 1000000n + 1000n };
  const json = (env.OTLP_ENCODING || "protobuf") === "json";
  fetch(ep.replace(/\/$/, "") + "/v1/traces", { method: "POST", headers: { "content-type": json ? "application/json" : "application/x-protobuf" },
    body: json ? spanJson(s) : spanProtobuf(s) }).catch(() => {});
}

// ---------------------------------------------------------------- events
async function audit({ claims, corr, action, outcome, resource, nodes }) {
  const host = env.PUBSUB_EMULATOR_HOST;
  if (!host) return;
  if (V === "CF-AUDIT/denied" && outcome === "denied") return;
  const auditId = crypto.randomUUID();
  const envl = {
    event_id: crypto.randomUUID(), event_key: `${PRODUCER}:audit:${auditId}`, schema: "audit.event.v1",
    occurred_at: new Date().toISOString(), producer: PRODUCER,
    correlation_id: V === "CF-AUDIT/corr" ? crypto.randomBytes(16).toString("hex") : corr,
    actor: V === "CF-AUDIT/actor" ? { sub: PRODUCER, kind: "service" } : { sub: claims.sub, kind: "user" },
    scope: { tenant: claims.scope.tenant, nodes: nodes.length ? nodes : [claims.scope.tenant] },
    data: { audit_id: auditId, action, outcome, resource },
  };
  if (V === "CF-EVENT-ENVELOPE/extra") envl.trace = "not-allowed";
  if (V === "CF-EVENT-ENVELOPE/payload") envl.data.client_ip = "10.0.0.1";
  const url = `http://${host}/v1/projects/${env.PUBSUB_PROJECT_ID || "platform-conformance"}/topics/audit.event.v1:publish`;
  await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ data: Buffer.from(JSON.stringify(envl)).toString("base64"), attributes: { schema: "audit.event.v1" } }] }) })
    .catch((e) => console.error("publish failed", e.code || e.message));
}

// ---------------------------------------------------------------- readiness: a real Postgres SSLRequest round trip
function dbReady() {
  return new Promise((resolve) => {
    let u; try { u = new URL(env.DATABASE_URL); } catch { return resolve(false); }
    const sock = net.connect({ host: u.hostname, port: Number(u.port || 5432) });
    let settled = false;
    const done = (ok) => { if (settled) return; settled = true; sock.destroy(); resolve(ok); };
    sock.setTimeout(2000, () => done(false));
    sock.on("error", () => done(false));
    sock.on("end", () => done(false));
    sock.on("close", () => done(false));
    sock.on("connect", () => { const b = Buffer.alloc(8); b.writeInt32BE(8, 0); b.writeInt32BE(80877103, 4); sock.write(b); });
    sock.on("data", (d) => done(d[0] === 0x53 || d[0] === 0x4e));
  });
}

// ---------------------------------------------------------------- http
const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(body === undefined ? "" : JSON.stringify(body));
};
const server = http.createServer(async (req, res) => {
  const start = BigInt(Date.now()) * 1000000n;
  const url = new URL(req.url, "http://x");
  const inCorr = req.headers["x-correlation-id"];
  const corr = typeof inCorr === "string" && CORR_RE.test(inCorr) ? inCorr : crypto.randomUUID();
  if (V !== "CF-TRACE/corr") res.setHeader("x-correlation-id", corr);
  let body = "";
  for await (const c of req) body += c;
  const path = url.pathname;
  try {
    if (req.method === "GET" && path === "/health") {
      return send(res, 200, V === "CF-HEALTH/leak" ? { status: "ok", config: { database_url: env.DATABASE_URL, pubsub_enabled: true } } : { status: "ok" });
    }
    if (req.method === "GET" && path === "/ready") {
      const ok = V === "CF-HEALTH/ready" ? true : await dbReady();
      return send(res, ok ? 200 : 503, { status: ok ? "ready" : "not_ready" });
    }
    if (V === "CF-NO-LOCAL-LOGIN/route" && req.method === "POST" && /\/(auth\/)?login$/.test(path)) {
      return send(res, 200, { ok: true }, { "set-cookie": "session=s1; HttpOnly; Path=/" });
    }
    const isList = req.method === "GET" && path === "/api/v1/items";
    const close = req.method === "POST" && /^\/api\/v1\/items\/([A-Za-z0-9-]+)\/close$/.exec(path);
    if (!isList && !close) return send(res, 404, { error: { code: "NOT_FOUND" } });
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    const claims = m ? await verify(m[1]) : null;
    if (!claims) return send(res, 401, { error: { code: "UNAUTHENTICATED" } });
    exportSpan(req.headers.traceparent, `${req.method} ${isList ? "/api/v1/items" : "/api/v1/items/:id/close"}`, start);
    if (isList) return send(res, 200, { items: ITEMS.filter((i) => V === "CF-SCOPE/all" || within(i.node, claims.scope.nodes)) });
    const item = ITEMS.find((i) => i.id === close[1]);
    const resource = { type: "item", id: close[1] };
    if (!claims.roles.includes("officer")) {
      await audit({ claims, corr, action: "item.close", outcome: "denied", resource, nodes: claims.scope.nodes });
      return send(res, 403, { error: { code: "FORBIDDEN" } });
    }
    if (!item || !within(item.node, claims.scope.nodes)) {
      await audit({ claims, corr, action: "item.close", outcome: "denied", resource, nodes: claims.scope.nodes });
      return send(res, 404, { error: { code: "NOT_FOUND" } });
    }
    await audit({ claims, corr, action: "item.close", outcome: "success", resource, nodes: [item.node] });
    return send(res, 200, { id: item.id, status: "closed" });
  } catch (e) {
    console.error("control error", e && e.message);
    return send(res, 500, { error: { code: "INTERNAL" } });
  }
});
server.listen(Number(env.PORT || 8080), "127.0.0.1", () => console.log(`control listening violate=${V}`));
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
