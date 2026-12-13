#!/usr/bin/env node
// Oracle-owned Phase 6 journey through the running one-URL stack (D-P6-9). Run by p6-09.sh.
//   EDGE_URL ONE_URL_USER ONE_URL_STATION_USER ONE_URL_PASSWORD ONE_URL_OTP PUBSUB_EMULATOR_HOST IQW_MANIFEST KB_MANIFEST node _journey6.mjs
// For the state user and the station user: one platform sign-in at the edge, then /iqw/ and /knowledge/ open and their
// APIs answer through the pp_at_<aud> cookie with no second sign-in. Every record the station user sees lies inside the
// station user's token scope; the state user sees strictly more; Knowledge serves reference documents (no node) to both;
// each app publishes audit.event.v1 carrying the platform correlation id: the edge's $request_id, which the edge sets
// as X-Correlation-ID upstream (client values overwritten, D-P2-2) and returns as X-Request-Id.
// The local edge uses a self-signed certificate; p6-09.sh sets NODE_TLS_REJECT_UNAUTHORIZED=0 for this process only.
import { readFileSync } from "node:fs";
import crypto from "node:crypto";

let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (c, m, x = "") => (c ? ok(m) : red(x ? `${m} (${x})` : m));
const EDGE = process.env.EDGE_URL.replace(/\/+$/, "");
const PS = process.env.PUBSUB_EMULATOR_HOST;
const PROJECT = process.env.PUBSUB_PROJECT_ID || "one-url-local";
const yamlLite = (p) => JSON.parse(JSON.stringify(parseYaml(readFileSync(p, "utf8"))));
// The manifests are YAML; a tiny loader through the monorepo's yaml dependency.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { parse: parseYaml } = require("yaml");
const APPS = [
  { aud: "iqw", mount: "iqw", producer: "iqw", manifest: yamlLite(process.env.IQW_MANIFEST), reference: false },
  { aud: "knowledge", mount: "knowledge", producer: "knowledge", manifest: yamlLite(process.env.KB_MANIFEST), reference: true },
];
const pathGet = (obj, expr) => { let cur = [obj]; for (const part of expr.split(".")) { const arr = part.endsWith("[]"); const key = arr ? part.slice(0, -2) : part; cur = cur.map((o) => (key ? o?.[key] : o)); if (arr) cur = cur.flatMap((x) => (Array.isArray(x) ? x : [])); } return cur; };
const edgePath = (aud, p) => (p.startsWith("/api/") ? `/api/${aud}/${p.slice(5)}` : p);
const within = (n, ps) => ps.some((p) => n === p || n.startsWith(`${p}.`));
const corr = () => `journey-${crypto.randomBytes(12).toString("hex")}`;

function session() {
  const jar = new Map();
  const absorb = (res) => { for (const sc of res.headers.getSetCookie?.() ?? []) { const [pair] = sc.split(";"); const i = pair.indexOf("="); const n = pair.slice(0, i), v = pair.slice(i + 1); if (v) jar.set(n, v); else jar.delete(n); } };
  const call = async (path, { method = "GET", body, headers = {} } = {}) => {
    const h = { accept: "application/json", ...headers };
    if (jar.size) h.cookie = [...jar].map(([n, v]) => `${n}=${v}`).join("; ");
    if (body !== undefined) h["content-type"] = "application/json";
    const res = await fetch(EDGE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(20000) });
    absorb(res); const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, text, json, headers: res.headers };
  };
  return { jar, call };
}
const claimsOf = (jwt) => { try { return JSON.parse(Buffer.from(String(jwt).split(".")[1], "base64url")); } catch { return null; } };

async function pullAudit(sub) {
  const out = [];
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`http://${PS}/v1/projects/${PROJECT}/subscriptions/${sub}:pull`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxMessages: 200, returnImmediately: true }) });
    const j = await r.json().catch(() => ({})); const acks = [];
    for (const m of j.receivedMessages ?? []) { acks.push(m.ackId); try { out.push(JSON.parse(Buffer.from(m.message.data, "base64").toString())); } catch { /* not json */ } }
    if (acks.length) await fetch(`http://${PS}/v1/projects/${PROJECT}/subscriptions/${sub}:acknowledge`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ackIds: acks }) });
    if (!acks.length) break;
  }
  return out;
}

async function journey(user) {
  const s = session(); const seen = {};
  const r = await s.call("/api/v1/platform/auth/login", { method: "POST", body: { username: user, password: process.env.ONE_URL_PASSWORD, totp: process.env.ONE_URL_OTP } });
  check(r.status === 200, `${user}: one platform sign-in at the edge`, `status ${r.status}`);
  if (r.status !== 200) return null;
  for (const a of APPS) {
    const ui = await s.call(`/${a.mount}/`, { headers: { accept: "text/html" } });
    check(ui.status === 200 && /<html/i.test(ui.text), `${user}: /${a.mount}/ opens`, `status ${ui.status}`);
    const t = await s.call("/api/v1/platform/auth/token", { method: "POST", body: { audience: a.aud } });
    check(t.status === 200 && s.jar.has(`pp_at_${a.aud}`), `${user}: pp_at_${a.aud} issued without a second sign-in`, `status ${t.status}`);
    const claims = claimsOf(s.jar.get(`pp_at_${a.aud}`));
    const nodes = claims?.scope?.nodes ?? [];
    check(nodes.length > 0 && (claims?.roles ?? []).length > 0, `${user}: ${a.aud} token carries roles and scope nodes`, JSON.stringify({ roles: claims?.roles, nodes }));
    const sc = a.manifest.scope; const cid = corr();
    const list = await s.call(edgePath(a.aud, sc.request.path), { method: sc.request.method ?? "GET", headers: { "x-correlation-id": cid } });
    check(list.status === 200, `${user}: ${a.aud} list through the edge`, `status ${list.status}`);
    const ids = pathGet(list.json, sc.ids).map(String); const ns = pathGet(list.json, sc.node_field);
    const scoped = ns.filter((n) => n !== null && n !== undefined && n !== "");
    check(scoped.length > 0, `${user}: ${a.aud} returns records with a node`, `${ids.length} records`);
    const outside = scoped.filter((n) => !within(String(n), nodes));
    check(outside.length === 0, `${user}: every ${a.aud} record lies inside the token scope`, `outside: ${[...new Set(outside)].slice(0, 3).join(",")}`);
    if (a.reference) check(ns.length > scoped.length, `${user}: knowledge serves reference documents (no node) as well`, `${ns.length - scoped.length} reference`);
    const act = a.manifest.audit.action; const cid2 = corr();
    const ar = await s.call(edgePath(a.aud, act.path), { method: act.method ?? "POST", body: act.body, headers: { "x-correlation-id": cid2 } });
    check(ar.status < 500, `${user}: ${a.aud} audited action answers (${ar.status})`);
    const rid = (r) => r.headers.get("x-request-id");
    check(!!rid(list) && !!rid(ar) && rid(ar) !== cid2, `${user}: edge issues its own correlation id (X-Request-Id), not the client's`);
    seen[a.aud] = { ids: new Set(ids), corr: [rid(list), rid(ar)].filter(Boolean) };
  }
  return seen;
}

async function main() {
  const sub = `journey6-${crypto.randomBytes(4).toString("hex")}`;
  const sr = await fetch(`http://${PS}/v1/projects/${PROJECT}/subscriptions/${sub}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ topic: `projects/${PROJECT}/topics/audit.event.v1` }) });
  check(sr.ok, "subscribed to audit.event.v1 on the stack's Pub/Sub emulator", `status ${sr.status}`);
  const state = await journey(process.env.ONE_URL_USER);
  const station = await journey(process.env.ONE_URL_STATION_USER);
  if (state && station) for (const a of APPS) {
    const st = state[a.aud]?.ids ?? new Set(), so = station[a.aud]?.ids ?? new Set();
    check([...so].every((x) => st.has(x)) && st.size > so.size, `${a.aud}: the state user sees strictly more than the station user`, `state ${st.size}, station ${so.size}`);
  }
  await new Promise((r) => setTimeout(r, 8000));
  const events = await pullAudit(sub);
  for (const a of APPS) {
    const want = new Set([...(state?.[a.aud]?.corr ?? []), ...(station?.[a.aud]?.corr ?? [])]);
    const hit = events.filter((e) => e.producer === a.producer && e.schema === "audit.event.v1" && want.has(e.correlation_id));
    check(hit.length > 0, `${a.aud}: audit.event.v1 arrives with the edge-issued correlation id of a journey request`, `${events.length} audit events seen`);
  }
}
main().catch((e) => red(`journey crashed: ${e?.stack ?? e}`)).finally(() => process.exit(fail));
