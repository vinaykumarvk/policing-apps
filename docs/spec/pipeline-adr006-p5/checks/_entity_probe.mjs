#!/usr/bin/env node
// Oracle-owned probe of ADR-006 Phase 5 (Entity Registry, Case360, Search). Run by p5-0N.sh, never by the agent's tests.
// Every expectation is the contract in docs/spec/adr006-p5/phased-plan.yaml (D-P5-1..6). Fingerprints are computed here
// with node:crypto, independently of the code under test; envelopes are validated with the catalogue's own validator.
//   node _entity_probe.mjs keygen  KEY_FILE                       -> prints PUBLIC_KEYS=<json> (test signing key, never prod)
//   node _entity_probe.mjs topics  KAFKA_BROKERS                  -> creates every platform topic + .dlq (1 partition)
//   node _entity_probe.mjs chassis FP_KEY FP_KEY_ID
//   node _entity_probe.mjs fir     KAFKA_BROKERS PG_URL PERSONS_FILE FP_KEY FP_KEY_ID LAST_SEQ
//   node _entity_probe.mjs registry KAFKA_BROKERS API_URL PG_URL KEY_FILE FP_KEY FP_KEY_ID
//   node _entity_probe.mjs readside KAFKA_BROKERS API_URL PG_URL KEY_FILE
//   node _entity_probe.mjs journey  EDGE_URL ONE_URL_USER ONE_URL_PASSWORD ONE_URL_OTP KAFKA_BROKERS PSQL_CMD FIR_INJECT_CMD
import { createRequire } from "node:module";
import { createHmac, randomUUID, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
const req = (p) => require(path.join(ROOT, p));
const catalogue = req("packages/api-integrations/dist/platform-catalogue/index.js");
const E = process.env;

let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (c, m, extra = "") => (c ? ok(m) : red(extra ? `${m} (${typeof extra === "string" ? extra : JSON.stringify(extra)})`.slice(0, 900) : m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
async function attempt(label, fn) { try { return await fn(); } catch (e) { red(`${label} threw: ${e?.message ?? e}`); return undefined; } }
async function until(fn, ms = 60000, step = 1000) { const t = Date.now() + ms; let v; do { v = await fn(); if (v) return v; await sleep(step); } while (Date.now() < t); return v; }

// ---- independent fingerprint reference (D-P5-1) ----
function nPhone(raw) {
  if (raw == null) return null; let d = String(raw).replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2); else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^[6-9][0-9]{9}$/.test(d) ? d : null;
}
function nNid(raw) { if (raw == null) return null; const d = String(raw).replace(/\D/g, ""); return d.length === 12 && !/^[01]/.test(d) ? d : null; }
function nHandle(platform, handle) {
  if (platform == null || handle == null) return null; const p = String(platform).trim().toLowerCase();
  const h = String(handle).trim().replace(/^@/, "").toLowerCase();
  return /^[a-z0-9_]+$/.test(p) && h ? `${p}:${h}` : null;
}
function nName(raw) {
  if (raw == null) return null;
  const t = String(raw).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z]/g, " ").split(/\s+/).filter((x) => x.length >= 2).sort();
  return t.length ? t.join(" ") : null;
}
function band({ age, dob, now = new Date() } = {}) {
  if (Number.isInteger(age) && age >= 0 && age <= 120) return Math.floor(age / 5) * 5;
  if (typeof dob === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dob)) {
    const b = new Date(`${dob}T00:00:00Z`); let a = now.getUTCFullYear() - b.getUTCFullYear();
    if (now.getUTCMonth() < b.getUTCMonth() || (now.getUTCMonth() === b.getUTCMonth() && now.getUTCDate() < b.getUTCDate())) a--;
    if (a >= 0 && a <= 120) return Math.floor(a / 5) * 5;
  }
  return null;
}
const hmacRef = (key, kind, v) => createHmac("sha256", Buffer.from(key, "utf8")).update(`${kind}:${v}`).digest("hex");
function fpRef(key, { phones = [], nationalIds = [], handles = [], name, age, dob } = {}) {
  const arr = (kind, xs) => [...new Set(xs.filter((x) => x != null).map((x) => hmacRef(key, kind, x)))].sort();
  const nk = nName(name);
  return { phone: arr("phone", phones.map(nPhone)), national_id: arr("national_id", nationalIds.map(nNid)),
    handle: arr("handle", handles.map((h) => nHandle(h.platform, h.handle))), name_key: nk ? hmacRef(key, "name", nk) : null, age_band: band({ age, dob }) };
}
const sameFp = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- Kafka (oracle side) ----
const { Kafka, logLevel } = req("node_modules/kafkajs");
const kafka = () => new Kafka({ clientId: `oracle-${process.pid}`, brokers: E.KAFKA_BROKERS.split(","), logLevel: logLevel.NOTHING, retry: { retries: 3 } });
const ALL_TOPICS = () => catalogue.PLATFORM_TOPICS.flatMap((t) => [t, `${t}.dlq`]);
async function ensureTopics(topics) {
  const admin = kafka().admin(); await admin.connect();
  try { await admin.createTopics({ topics: topics.map((topic) => ({ topic, numPartitions: 1, replicationFactor: 1 })), waitForLeaders: true }); }
  finally { await admin.disconnect(); }
}
async function readTopic(topic, done, timeoutMs = 60000, settleMs = 0) {
  await ensureTopics([topic]);
  const c = kafka().consumer({ groupId: `oracle-${randomUUID()}` }); const seen = [];
  await c.connect(); await c.subscribe({ topic, fromBeginning: true });
  let resolve; const finished = new Promise((r) => (resolve = r));
  await c.run({ eachMessage: async ({ message }) => {
    let env = null; try { env = JSON.parse(message.value.toString()); } catch { /* not JSON */ }
    seen.push({ key: message.key?.toString(), raw: message.value.toString(), env });
    if (done(seen)) resolve();
  } });
  await Promise.race([finished, sleep(timeoutMs)]);
  if (settleMs) await sleep(settleMs); // keep reading: messages after the expected set count too (e.g. a forbidden extra)
  await c.disconnect().catch(() => undefined);
  return seen;
}
let producer;
async function publish(topic, env) {
  const v = catalogue.validatePlatformEvent(topic, env);
  if (!v.ok) { red(`oracle envelope for ${topic} invalid: ${JSON.stringify(v.errors)}`); return; }
  if (!producer) { producer = kafka().producer(); await producer.connect(); }
  const keyPath = ({ "cctns.fir.v1": "data.fir_id", "forensic.finding.v1": "data.finding_id", "entity.observed.v1": "data.source_key",
    "entity.resolved.v1": "data.entity_id", "entity.linked.v1": "data.link_id" }[topic]).split(".");
  let k = env; for (const p of keyPath) k = k?.[p];
  await producer.send({ topic, messages: [{ key: String(k), value: JSON.stringify(env),
    headers: { schema: env.schema, producer: env.producer, event_id: env.event_id, correlation_id: env.correlation_id } }] });
}
const envelope = (topic, producerId, eventKey, data, nodes) => ({
  event_id: randomUUID(), event_key: eventKey, schema: topic, occurred_at: new Date().toISOString(), producer: producerId,
  correlation_id: randomBytes(16).toString("hex"), actor: { sub: producerId, kind: "service" }, scope: { tenant: "ap-police", nodes },
  data_classification: "synthetic", data,
});
const obsEnv = ({ service, recordId, version = 1, status = "active", fp, keyId, nodes, contextRefs }) => envelope("entity.observed.v1", service,
  `${service}:${recordId}:${version}`, { source_key: `${service}:${recordId}`, source_ref: { service, record_id: recordId }, record_version: version,
    entity_type: "person", status, fingerprints: fp, fingerprint_key_id: keyId, ...(contextRefs ? { context_refs: contextRefs } : {}) }, nodes);

// ---- tokens (oracle test key; never the production signing key) ----
const jose = req("node_modules/jose");
const authz = () => req("packages/authz/dist/index.js");
async function signingKey() {
  const jwk = JSON.parse(fs.readFileSync(E.KEY_FILE, "utf8"));
  return { key: await jose.importJWK(jwk, "EdDSA"), kid: jwk.kid, publicJwk: { ...jwk, d: undefined } };
}
let SK;
async function mint(aud, roles, nodes, user = "oracle.reviewer") {
  SK ??= await signingKey();
  const now = new Date();
  const { token } = await authz().mintAccessToken(SK, { aud, sub: `user-${user}`, preferred_username: user, roles, scope: { tenant: "ap-police", nodes },
    postings: [], sid: randomUUID(), auth_time: Math.floor(now.getTime() / 1000) - 5 }, now);
  return token;
}
async function api(base, p, { token, method = "GET", body } = {}) {
  const h = { accept: "application/json" }; if (token) h.authorization = `Bearer ${token}`; if (body !== undefined) h["content-type"] = "application/json";
  const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}

// ======================================================================================================================
async function keygen() {
  const { privateKey } = await jose.generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const jwk = { ...(await jose.exportJWK(privateKey)), kid: `oracle-${randomBytes(4).toString("hex")}`, alg: "EdDSA", use: "sig" };
  fs.writeFileSync(E.KEY_FILE, JSON.stringify(jwk), { mode: 0o600 });
  const { d, ...pub } = jwk;
  console.log(`PUBLIC_KEYS=${JSON.stringify({ keys: [pub] })}`);
}
async function topics() { await ensureTopics(ALL_TOPICS()); ok(`created ${ALL_TOPICS().length} topics (incl. .dlq)`); }

// ======================================================================================================================
// P5-01: the api-core fingerprint chassis and the new token audiences.
async function chassis() {
  // ENTITY_MODULE: planning-time validation only (a reference implementation); the oracle never sets it.
  const core = E.ENTITY_MODULE ? require(E.ENTITY_MODULE) : req("packages/api-core/dist/index.js");
  const names = ["normalizePhone", "normalizeNationalId", "normalizeHandle", "normalizeName", "ageBand", "createFingerprinter", "fingerprinterFromEnv", "buildObservationEnvelope"];
  for (const n of names) check(typeof core[n] === "function", `@puda/api-core exports ${n}`);
  check(core.ENTITY_OBSERVED_TOPIC === "entity.observed.v1", "ENTITY_OBSERVED_TOPIC = entity.observed.v1");
  if (fail) return;
  const phones = [["+91 98765 43210", "9876543210"], ["919876543210", "9876543210"], ["09876543210", "9876543210"], ["98765-43210", "9876543210"],
    ["5876543210", null], ["12345", null], ["", null], ["+1 415 555 0100", null], ["98765432101", null]];
  for (const [i, o] of phones) check(core.normalizePhone(i) === o, `normalizePhone(${JSON.stringify(i)}) = ${o}`, String(core.normalizePhone(i)));
  for (const [i, o] of [["2345 6789 0123", "234567890123"], ["012345678901", null], ["123456789012", null], ["23456789012", null], ["2345678901234", null]])
    check(core.normalizeNationalId(i) === o, `normalizeNationalId(${JSON.stringify(i)}) = ${o}`, String(core.normalizeNationalId(i)));
  for (const [p, h, o] of [["X", "@Ravi_K", "x:ravi_k"], [" instagram ", " Ravi.K ", "instagram:ravi.k"], ["you tube", "a", null], ["x", "@", null], ["x", "", null]])
    check(core.normalizeHandle(p, h) === o, `normalizeHandle(${JSON.stringify(p)}, ${JSON.stringify(h)}) = ${o}`, String(core.normalizeHandle(p, h)));
  for (const [i, o] of [["Ravi  Kumar Reddy", "kumar ravi reddy"], ["Md. Abdul Rahim", "abdul md rahim"], ["José Ñúñez", "jose nunez"], ["A B", null], ["  ", null]])
    check(core.normalizeName(i) === o, `normalizeName(${JSON.stringify(i)}) = ${o}`, String(core.normalizeName(i)));
  const now = new Date("2026-12-11T00:00:00Z");
  for (const [a, o] of [[{ age: 34 }, 30], [{ age: 35 }, 35], [{ age: 0 }, 0], [{ age: 121 }, null], [{ age: 3.5 }, null], [{ dob: "1990-12-12", now }, 35], [{ dob: "1990-12-11", now }, 35], [{ dob: "1991-12-12", now }, 30], [{}, null]])
    check(core.ageBand(a) === o, `ageBand(${JSON.stringify(a)}) = ${o}`, String(core.ageBand(a)));

  const key = E.FP_KEY, keyId = E.FP_KEY_ID;
  for (const bad of [{ key: "short", keyId }, { key, keyId: "Bad Id" }, { key, keyId: "" }]) {
    let threw = false; try { core.createFingerprinter(bad); } catch { threw = true; }
    check(threw, `createFingerprinter refuses ${bad.key === "short" ? "a key under 32 characters" : `key id ${JSON.stringify(bad.keyId)}`}`);
  }
  const f = core.createFingerprinter({ key, keyId });
  check(f.keyId === keyId, "fingerprinter keyId");
  check(f.hmac("phone", "9876543210") === hmacRef(key, "phone", "9876543210"), "hmac(phone) = HMAC-SHA256(key, \"phone:<normalized>\") hex");
  check(f.hmac("name", "kumar ravi") === hmacRef(key, "name", "kumar ravi"), "hmac(name) matches the reference");
  const input = { phones: ["+91 98765 43210", "9876543210", "12345", "09123456789"], nationalIds: ["2345 6789 0123", "0123"],
    handles: [{ platform: "X", handle: "@Ravi_K" }, { platform: "x", handle: "ravi_k" }, { platform: "bad platform", handle: "z" }], name: "Ravi  Kumar Reddy", age: 34 };
  const got = f.fingerprints(input), want = fpRef(key, input);
  check(sameFp(got, want), "fingerprints(): sorted unique hex arrays, name_key, age_band match the reference", { got, want });
  check(sameFp(f.fingerprints({}), { phone: [], national_id: [], handle: [], name_key: null, age_band: null }), "fingerprints({}) is empty", f.fingerprints({}));
  const g = core.createFingerprinter({ key: `${key}x`, keyId });
  check(g.hmac("phone", "9876543210") !== f.hmac("phone", "9876543210"), "a different key gives a different fingerprint");

  check(core.fingerprinterFromEnv({}) === null, "fingerprinterFromEnv: both unset -> null");
  for (const env of [{ ENTITY_FINGERPRINT_KEY: key }, { ENTITY_FINGERPRINT_KEY_ID: keyId }, { ENTITY_FINGERPRINT_KEY: "short", ENTITY_FINGERPRINT_KEY_ID: keyId }]) {
    let threw = false; try { core.fingerprinterFromEnv(env); } catch { threw = true; }
    check(threw, `fingerprinterFromEnv throws for ${Object.keys(env).join("+")}${env.ENTITY_FINGERPRINT_KEY === "short" ? " (short key)" : " only"}`);
  }
  const fe = core.fingerprinterFromEnv({ ENTITY_FINGERPRINT_KEY: key, ENTITY_FINGERPRINT_KEY_ID: keyId });
  check(fe && fe.hmac("phone", "9876543210") === hmacRef(key, "phone", "9876543210"), "fingerprinterFromEnv builds the same fingerprinter");

  const args = { producer: "dopams", sourceRef: { service: "dopams", record_id: "subject:oracle-1" }, recordVersion: 7, status: "active", fingerprints: got,
    keyId, contextRefs: [{ service: "case-fir", record_id: "fir:700001" }], scope: { tenant: "ap-police", nodes: ["ap"] }, correlationId: randomBytes(16).toString("hex"),
    actor: { sub: "dopams", kind: "service" } };
  const env = await attempt("buildObservationEnvelope", () => core.buildObservationEnvelope(args));
  if (env) {
    const v = catalogue.validatePlatformEvent("entity.observed.v1", env);
    check(v.ok, "buildObservationEnvelope output passes the catalogue validator", v.errors);
    check(env.schema === "entity.observed.v1" && env.producer === "dopams" && env.event_key === "dopams:subject:oracle-1:7", "envelope schema, producer, event_key <service>:<record_id>:<version>", env.event_key);
    check(env.data?.source_key === "dopams:subject:oracle-1" && env.data?.entity_type === "person" && env.data?.fingerprint_key_id === keyId, "data.source_key, entity_type person (default), fingerprint_key_id");
    check(UUID.test(env.event_id ?? ""), "fresh uuid event_id");
    check(sameFp(env.data?.fingerprints, want), "data.fingerprints carried unchanged");
    const s = JSON.stringify(env);
    check(!/9876543210|234567890123|ravi_k|Ravi|Kumar/i.test(s), "no raw identifier or name in the envelope");
  }
  let threw = null; try { core.buildObservationEnvelope({ ...args, fingerprints: { ...got, phone: ["9876543210"] } }); } catch (e) { threw = e; }
  check(threw instanceof core.EventContractError, "a raw value in place of a fingerprint -> EventContractError", String(threw?.name ?? threw));

  // token audiences (D-P5-1)
  const z = authz();
  for (const a of ["entity-registry", "read-models"]) check(z.ACCESS_TOKEN_AUDIENCES.includes(a), `authz ACCESS_TOKEN_AUDIENCES includes ${a}`);
  check(!z.ACCESS_TOKEN_AUDIENCES.includes("read-side"), "no audience named read-side (audiences are services.json ids)");
  for (const a of ["entity-registry", "read-models"]) {
    const { privateKey } = await jose.generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
    const t = await attempt(`mintAccessToken aud ${a}`, () => z.mintAccessToken({ key: privateKey, kid: "oracle", publicJwk: {} },
      { aud: a, sub: "user-oracle", preferred_username: "oracle", roles: ["viewer"], scope: { tenant: "ap-police", nodes: ["ap"] }, postings: [], sid: randomUUID(), auth_time: Math.floor(Date.now() / 1000) }, new Date()));
    check(!!t?.token, `an at+jwt for audience ${a} is valid under the claims schema`);
  }
}

// ======================================================================================================================
// P5-02: case-fir emits entity.observed.v1 for FIR accused (D-P5-2), fingerprints checked against the oracle reference.
async function fir() {
  const P = JSON.parse(fs.readFileSync(E.PERSONS_FILE, "utf8")); const key = E.FP_KEY, keyId = E.FP_KEY_ID;
  const expect = [];
  for (const c of P.feed) for (const p of P.persons[c.fir_id].filter((x) => x.role_cd === "ACC"))
    expect.push({ c, p, sk: `case-fir:person:${p.person_id}`, fp: fpRef(key, { phones: [p.mobile_no], nationalIds: [p.uid_no], name: p.name_en, age: p.age_yrs ?? undefined }) });
  const seen = await readTopic("entity.observed.v1", (s) => expect.every((x) => s.some((m) => m.env?.event_key === `${x.sk}:${x.c.change_seq}`)), 120000, 6000);
  for (const x of expect) {
    const m = seen.find((y) => y.env?.event_key === `${x.sk}:${x.c.change_seq}`);
    check(!!m, `entity.observed.v1 ${x.sk} v${x.c.change_seq} on Kafka`);
    if (!m) continue;
    const v = catalogue.validatePlatformEvent("entity.observed.v1", m.env); check(v.ok, `${x.sk} v${x.c.change_seq}: catalogue-valid`, v.errors);
    const d = m.env.data;
    check(m.env.producer === "case-fir" && m.key === x.sk && d.source_key === x.sk && d.record_version === x.c.change_seq && d.status === "active" && d.entity_type === "person",
      `${x.sk} v${x.c.change_seq}: producer, message key, source_key, record_version = change_seq, status, entity_type`, { key: m.key, d: { ...d, fingerprints: undefined } });
    check(d.source_ref?.service === "case-fir" && d.source_ref?.record_id === `person:${x.p.person_id}`, `${x.sk}: source_ref person:<person_id>`);
    check(d.fingerprint_key_id === keyId, `${x.sk}: fingerprint_key_id`);
    check(sameFp(d.fingerprints, x.fp), `${x.sk} v${x.c.change_seq}: fingerprints equal the oracle's HMAC of the unmasked identifiers`, { got: d.fingerprints, want: x.fp });
    check(JSON.stringify(d.context_refs) === JSON.stringify([{ service: "case-fir", record_id: `fir:${x.c.fir_id}` }]), `${x.sk}: context_refs [fir:${x.c.fir_id}]`, d.context_refs);
    check(JSON.stringify(m.env.scope?.nodes) === JSON.stringify([`ps:${x.c.ps_cd}`]), `${x.sk}: scope nodes [ps:${x.c.ps_cd}]`, m.env.scope);
  }
  const accused = new Set(expect.map((x) => x.sk));
  const others = seen.filter((m) => m.env?.data?.source_key && !accused.has(m.env.data.source_key));
  check(others.length === 0, "no observation for victims, complainants or witnesses", others.map((m) => m.env.data.source_key));
  const raws = [...new Set(Object.values(P.persons).flat().flatMap((p) => [p.mobile_no, nPhone(p.mobile_no), p.uid_no, p.name_en, nName(p.name_en),
    ...(p.name_en ?? "").split(/[^A-Za-z]+/).filter((w) => w.length > 3)]))].filter((x) => x && x.length >= 4);
  const leaks = seen.filter((m) => raws.some((r) => m.raw.toLowerCase().includes(r.toLowerCase())));
  check(leaks.length === 0, "no raw mobile, Aadhaar or name in any entity.observed.v1 message");
  const dup = new Map(); for (const m of seen) if (m.env?.event_key) dup.set(m.env.event_key, (dup.get(m.env.event_key) ?? 0) + 1);
  check([...dup.values()].every((n) => n === 1), "no observation published twice for the same event_key", [...dup].filter(([, n]) => n > 1));
  // case_fir database: outbox rows for the topic, nothing raw anywhere in case-fir's own tables
  const pg = req("node_modules/pg"); const pool = new pg.Pool({ connectionString: E.PG_URL });
  const o = (await pool.query(`SELECT count(*) n, count(*) FILTER (WHERE published_at IS NULL) un FROM case_fir.event_outbox WHERE topic='entity.observed.v1'`)).rows[0];
  check(Number(o.n) === expect.length && o.un === "0", `case_fir.event_outbox holds ${expect.length} observations, all published (${o.n}/${o.un} unpublished)`);
  const tabs = (await pool.query(`SELECT table_schema s, table_name t FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_type='BASE TABLE'`)).rows;
  for (const { s, t } of tabs) {
    const r = (await pool.query(`SELECT count(*) n FROM "${s}"."${t}" x WHERE x::text ~* $1`, [raws.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")])).rows[0];
    if (r.n !== "0") red(`case-fir table ${s}.${t} holds a raw identifier or name (${r.n} rows)`);
  }
  ok(`scanned ${tabs.length} case-fir tables for raw identifiers`);
  await pool.end();
}

// ======================================================================================================================
// P5-03: the Entity Registry service (D-P5-3) — observations in, officer-reviewed candidates, reversible merges.
async function registry() {
  const B = E.API_URL.replace(/\/+$/, ""), key = E.FP_KEY, keyId = E.FP_KEY_ID;
  const H = JSON.parse(fs.readFileSync(path.join(ROOT, "apps/cctns-simulator/data/ap-hierarchy.json"), "utf8")).nodes.filter((n) => n.cctns_ps_cd && n.level === "POLICE_STATION");
  const A = H[0], Bst = H.find((n) => n.path.split(".")[2] !== A.path.split(".")[2]);
  const distA = A.path.split(".").slice(0, 3).join(".");
  const sfx = randomBytes(3).toString("hex");
  const P1 = "9876500001", P2 = "9876500002", P3 = "9876500003", HANDLE = { platform: "x", handle: `oracle_${sfx}` };
  const R = {
    r1: { service: "case-fir", recordId: `person:88${sfx}01`, nodes: [`ps:${A.cctns_ps_cd}`], in: { phones: [P1], name: "Anil Kumar Oracle", age: 31 } },
    r2: { service: "dopams", recordId: `subject:oracle-${sfx}-2`, nodes: [A.path], in: { phones: [P1], handles: [HANDLE], name: "Anil Kumar Oracle", age: 33 } },
    r3: { service: "social-media", recordId: `actor:oracle-${sfx}-3`, nodes: ["ap"], in: { handles: [HANDLE], name: "anil_k" } },
    r4: { service: "dopams", recordId: `subject:oracle-${sfx}-4`, nodes: [A.path], in: { name: "Kumar  Anil  Oracle", age: 36 } },
    r5: { service: "case-fir", recordId: `person:88${sfx}05`, nodes: [`ps:${Bst.cctns_ps_cd}`], in: { phones: [P2], name: "Bhaskar Oracle", age: 50 } },
    r6: { service: "dopams", recordId: `subject:oracle-${sfx}-6`, nodes: [Bst.path], in: { phones: [P2], name: "Bhaskara Rao Oracle", age: 20 } },
  };
  const ref = (r) => `${r.service}|${r.recordId}`;
  const allFps = new Set();
  const pub = async (r, version = 1, extra = {}) => {
    const fp = fpRef(key, { ...r.in, ...extra }); for (const v of [...fp.phone, ...fp.national_id, ...fp.handle, fp.name_key]) if (v) allFps.add(v);
    await publish("entity.observed.v1", obsEnv({ service: r.service, recordId: r.recordId, version, fp, keyId, nodes: r.nodes }));
  };
  const T = {
    rev: await mint("entity-registry", ["reviewer", "viewer"], ["ap"]),
    view: await mint("entity-registry", ["viewer"], ["ap"], "oracle.viewer"),
    revA: await mint("entity-registry", ["reviewer", "viewer"], [distA], "oracle.district"),
    other: await mint("dopams", ["viewer"], ["ap"]),
  };
  const texts = [];
  const call = async (p, o = {}) => { const r = await api(B, p, o); texts.push(r.text); return r; };
  const bySource = (r, tok = T.rev) => call(`/api/v1/entities/by-source/${encodeURIComponent(r.service)}/${encodeURIComponent(r.recordId)}`, { token: tok });

  // auth
  check((await call("/api/v1/candidates")).status === 401, "GET /api/v1/candidates without a token -> 401");
  check((await call("/api/v1/candidates", { token: T.other })).status === 401, "a dopams-audience token -> 401");
  const h = await call("/health"); check(h.status === 200, "/health 200");

  for (const r of Object.values(R)) await pub(r);
  const ents = await until(async () => { const out = {}; for (const [k, r] of Object.entries(R)) { const x = await bySource(r); if (x.status !== 200) return null; out[k] = x.json; } return out; }, 90000, 1500);
  check(!!ents, "every observed source record resolves by source (200)");
  if (!ents) return;
  const ids = Object.fromEntries(Object.entries(ents).map(([k, v]) => [k, v.entity_id]));
  check(new Set(Object.values(ids)).size === 6 && Object.values(ids).every((i) => UUID.test(i ?? "")), "one entity (uuid) per source record — nothing merged automatically (OD-1)", ids);
  for (const [k, r] of Object.entries(R)) {
    const e = ents[k];
    check(e.entity_type === "person" && e.version === 1 && e.merged_into == null && Array.isArray(e.records) && e.records.length === 1 && e.records[0].service === r.service && e.records[0].record_id === r.recordId,
      `${k}: entity {entity_type person, version 1, merged_into null, records [${r.service} ${r.recordId}]}`, e);
  }
  const resolved = await readTopic("entity.resolved.v1", (s) => Object.values(ids).every((i) => s.some((m) => m.env?.data?.entity_id === i)), 60000);
  for (const [k, i] of Object.entries(ids)) {
    const m = resolved.find((x) => x.env?.data?.entity_id === i && x.env.data.entity_version === 1);
    check(m && catalogue.validatePlatformEvent("entity.resolved.v1", m.env).ok && m.env.producer === "entity-registry" && m.env.data.resolution_method === "deterministic" && m.env.data.confidence === 1
      && m.env.data.source_refs.length === 1 && m.env.data.source_refs[0].record_id === R[k].recordId, `${k}: entity.resolved.v1 v1 deterministic, confidence 1, its source ref`, m?.env?.data);
  }

  const pairOf = (c) => new Set([...(c.records_a ?? []), ...(c.records_b ?? [])].map((x) => `${x.service}|${x.record_id}`));
  const findPair = (list, a, b) => (list ?? []).find((c) => { const s = pairOf(c); return s.has(ref(a)) && s.has(ref(b)); });
  const list = async (q = "", tok = T.rev) => (await call(`/api/v1/candidates${q}`, { token: tok })).json?.candidates ?? null;
  const strong = await until(async () => { const l = await list(); return l && findPair(l, R.r1, R.r2) && findPair(l, R.r2, R.r3) && findPair(l, R.r5, R.r6) ? l : null; }, 60000, 1500);
  check(!!strong, "GET /api/v1/candidates lists the strong candidates r1~r2 (phone), r2~r3 (handle), r5~r6 (phone)", await list());
  if (!strong) return;
  const c12 = findPair(strong, R.r1, R.r2), c23 = findPair(strong, R.r2, R.r3), c56 = findPair(strong, R.r5, R.r6);
  check(c12.status === "open" && c12.score === 0.9 && c12.basis.includes("phone") && UUID.test(c12.candidate_id), "r1~r2: open, score 0.9, basis phone", c12);
  check(c23.score === 0.9 && c23.basis.includes("handle"), "r2~r3: score 0.9, basis handle", c23);
  check(!findPair(strong, R.r1, R.r4) && !findPair(strong, R.r2, R.r4), "the default list (basis strong) hides weak name+age candidates");
  const weak = await list("?basis=weak");
  const w = weak && (findPair(weak, R.r1, R.r4) || findPair(weak, R.r2, R.r4));
  check(!!w && w.score === 0.5 && JSON.stringify(w.basis) === JSON.stringify(["name_age"]), "?basis=weak lists the name+age candidate with r4 (score 0.5, basis [name_age])", weak);
  check(!findPair(weak ?? [], R.r1, R.r3), "no candidate between records that share nothing");
  const all = await list("?basis=all"); check(all && findPair(all, R.r1, R.r2) && (findPair(all, R.r1, R.r4) || findPair(all, R.r2, R.r4)), "?basis=all lists strong and weak");
  check((await call("/api/v1/candidates?limit=500", { token: T.rev })).status === 400, "limit outside 1..200 -> 400");

  // scope: a district-A reviewer sees only candidates whose both sides are inside district A
  const la = await list("?basis=all", T.revA);
  check(la && findPair(la, R.r1, R.r2), "district-A reviewer sees r1~r2 (ps:<cd> translated to its hierarchy path)", la);
  check(la && !findPair(la, R.r5, R.r6), "district-A reviewer does not see the district-B candidate r5~r6");
  check(la && !findPair(la, R.r2, R.r3), "district-A reviewer does not see r2~r3 (r3 is state-level 'ap')");
  check((await bySource(R.r5, T.revA)).status === 404, "district-A reviewer: by-source of a district-B record -> 404");
  check((await call(`/api/v1/entities/${ids.r6}`, { token: T.revA })).status === 404, "district-A reviewer: GET a district-B entity -> 404");
  check((await call(`/api/v1/candidates/${c56.candidate_id}/accept`, { token: T.revA, method: "POST", body: { reason: "oracle out of scope" } })).status === 404, "district-A reviewer: accept an invisible candidate -> 404");

  // linked events for open candidates
  const linked = await readTopic("entity.linked.v1", (s) => [c12, c23, c56].every((c) => s.some((m) => m.env?.data?.link_id === c.candidate_id)), 60000);
  for (const c of [c12, c23, c56]) {
    const m = linked.find((x) => x.env?.data?.link_id === c.candidate_id);
    check(m && catalogue.validatePlatformEvent("entity.linked.v1", m.env).ok && m.env.data.link_type === "same_as_candidate" && m.env.data.status === "active" && m.env.data.confidence === 0.9 && m.env.data.basis_refs.length === 2,
      `entity.linked.v1 same_as_candidate active for candidate ${c.candidate_id.slice(0, 8)}`, m?.env?.data);
  }

  // roles and validation
  let r = await call(`/api/v1/candidates/${c12.candidate_id}/accept`, { token: T.view, method: "POST", body: { reason: "oracle viewer" } });
  check(r.status === 403 && r.json?.error?.code === "ENTITY_REVIEW_FORBIDDEN", "viewer accept -> 403 ENTITY_REVIEW_FORBIDDEN", r.text.slice(0, 200));
  r = await call(`/api/v1/candidates/${c12.candidate_id}/accept`, { token: T.rev, method: "POST", body: { reason: "x" } });
  check(r.status === 400, "reason shorter than 3 characters -> 400", r.status);
  check((await call(`/api/v1/candidates/${randomUUID()}/accept`, { token: T.rev, method: "POST", body: { reason: "oracle none" } })).status === 404, "unknown candidate -> 404");

  // reject r5~r6; not reopened by the same fingerprints; reopened by a new shared fingerprint
  r = await call(`/api/v1/candidates/${c56.candidate_id}/reject`, { token: T.rev, method: "POST", body: { reason: "oracle: different people" } });
  check(r.status === 200 && r.json?.status === "rejected" && r.json?.candidate_id === c56.candidate_id, "reject -> 200 {candidate_id, status rejected}", r.text.slice(0, 200));
  check((await call(`/api/v1/candidates/${c56.candidate_id}/reject`, { token: T.rev, method: "POST", body: { reason: "oracle again" } })).status === 409, "reject again -> 409");
  check(findPair(await list("?status=rejected"), R.r5, R.r6)?.status === "rejected", "?status=rejected lists it");
  await pub(R.r6, 2);
  await sleep(6000);
  check(!findPair(await list("?basis=all"), R.r5, R.r6), "an observation with the same fingerprints does not reopen a rejected pair");
  await pub(R.r6, 3, { nationalIds: ["234567890123"] }); await pub(R.r5, 2, { nationalIds: ["234567890123"] });
  const reopened = await until(async () => findPair(await list("?basis=all"), R.r5, R.r6), 30000, 1500);
  check(!!reopened && reopened.status === "open" && reopened.basis.includes("national_id"), "a newly shared national_id fingerprint reopens the pair", reopened);

  // accept r1~r2: survivor = the earlier-created entity (r1)
  r = await call(`/api/v1/candidates/${c12.candidate_id}/accept`, { token: T.rev, method: "POST", body: { reason: "oracle: same phone, same person" } });
  const m1 = r.json ?? {};
  check(r.status === 200 && UUID.test(m1.merge_id ?? "") && m1.survivor_entity_id === ids.r1 && m1.merged_entity_id === ids.r2 && m1.entity_version === 2,
    "accept r1~r2 -> 200 {merge_id, survivor r1's entity, merged r2's entity, entity_version 2}", r.text.slice(0, 300));
  check((await call(`/api/v1/candidates/${c12.candidate_id}/accept`, { token: T.rev, method: "POST", body: { reason: "oracle again" } })).json?.error?.code === "CANDIDATE_NOT_OPEN", "accept again -> 409 CANDIDATE_NOT_OPEN");
  let e2 = (await bySource(R.r2)).json;
  check(e2?.entity_id === ids.r1 && e2.records.length === 2, "by-source r2 now resolves to the survivor with both records", e2);
  const merged = (await call(`/api/v1/entities/${ids.r2}`, { token: T.rev })).json;
  check(merged?.merged_into === ids.r1, "the merged entity reports merged_into = survivor", merged);
  const res2 = await readTopic("entity.resolved.v1", (s) => s.some((m) => m.env?.data?.entity_id === ids.r1 && m.env.data.entity_version === 2), 60000);
  const rv = res2.find((m) => m.env?.data?.entity_id === ids.r1 && m.env.data.entity_version === 2)?.env?.data;
  check(rv && rv.resolution_method === "manual" && rv.confidence === 0.9 && JSON.stringify(rv.merged_entity_ids) === JSON.stringify([ids.r2]) && rv.source_refs.length === 2,
    "entity.resolved.v1 v2: manual, confidence = score, merged_entity_ids [r2], both source refs", rv);

  // accept the (recomputed) candidate joining r3 to the survivor: one entity across case-fir, dopams, social-media
  const c3 = await until(async () => { const l = await list(); return (l ?? []).find((c) => c.status === "open" && pairOf(c).has(ref(R.r3)) && (pairOf(c).has(ref(R.r1)) || pairOf(c).has(ref(R.r2)))); }, 30000, 1500);
  check(!!c3, "after the merge an open candidate joins r3 to the survivor");
  let m2 = null;
  if (c3) {
    r = await call(`/api/v1/candidates/${c3.candidate_id}/accept`, { token: T.rev, method: "POST", body: { reason: "oracle: same handle" } });
    m2 = r.json; check(r.status === 200 && m2?.survivor_entity_id === ids.r1, "accept the r3 candidate -> survivor r1's entity", r.text.slice(0, 300));
    const e3 = (await bySource(R.r3)).json;
    const svcs = new Set((e3?.records ?? []).map((x) => x.service));
    check(e3?.entity_id === ids.r1 && svcs.has("case-fir") && svcs.has("dopams") && svcs.has("social-media"), "one entity resolves case-fir, dopams and social-media records (ADR exit criterion)", e3);
    const eA = (await call(`/api/v1/entities/${ids.r1}`, { token: T.revA })).json;
    check(eA && (eA.records ?? []).every((x) => x.service !== "social-media"), "a district-A reader sees only the visible members (not the state-level actor)", eA);
  }

  // revert the first merge: r2 back on its own entity, r1 and r3 stay together
  r = await call(`/api/v1/merges/${m1.merge_id}/revert`, { token: T.view, method: "POST", body: { reason: "oracle viewer" } });
  check(r.status === 403, "viewer revert -> 403", r.status);
  r = await call(`/api/v1/merges/${m1.merge_id}/revert`, { token: T.rev, method: "POST", body: { reason: "oracle: wrong merge" } });
  check(r.status === 200 && r.json?.merge_id === m1.merge_id && JSON.stringify(r.json?.entity_ids) === JSON.stringify([ids.r1, ids.r2]), "revert -> 200 {merge_id, entity_ids [survivor, restored]}", r.text.slice(0, 300));
  r = await call(`/api/v1/merges/${m1.merge_id}/revert`, { token: T.rev, method: "POST", body: { reason: "oracle again" } });
  check(r.status === 409 && r.json?.error?.code === "MERGE_ALREADY_REVERTED", "revert again -> 409 MERGE_ALREADY_REVERTED", r.text.slice(0, 200));
  e2 = (await bySource(R.r2)).json; const e1 = (await bySource(R.r1)).json; const e3b = (await bySource(R.r3)).json;
  check(e2?.entity_id === ids.r2 && e2.merged_into == null && e2.records.length === 1, "after revert r2 resolves to its own restored entity", e2);
  check(e1?.entity_id === ids.r1 && e3b?.entity_id === ids.r1, "r1 and r3 stay on the survivor");

  // idempotency: replaying an applied version changes nothing
  const before = (await call(`/api/v1/entities/${ids.r4}`, { token: T.rev })).json?.version;
  await pub(R.r4, 1); await sleep(4000);
  check((await call(`/api/v1/entities/${ids.r4}`, { token: T.rev })).json?.version === before, "a replayed observation version is ignored (entity version unchanged)");

  // audit and leak checks
  const aud = await readTopic("audit.event.v1", (s) => ["entity.merge", "entity.merge.revert"].every((a) => s.some((m) => m.env?.producer === "entity-registry" && m.env.data?.action === a)), 60000);
  for (const a of ["entity.merge", "entity.merge.revert"]) {
    const m = aud.find((x) => x.env?.producer === "entity-registry" && x.env.data?.action === a);
    check(m && catalogue.validatePlatformEvent("audit.event.v1", m.env).ok && m.env.actor?.kind !== "service" && m.env.actor?.sub !== "entity-registry", `audit.event.v1 ${a} from entity-registry, actor = the officer (not the service)`, m?.env?.actor);
  }
  check(aud.some((m) => m.env?.producer === "entity-registry" && /reject/.test(m.env.data?.action ?? "")), "the reject decision is audited too");
  const leaked = texts.filter((t) => [...allFps].some((f) => t.includes(f)));
  check(leaked.length === 0, "no API response carries a fingerprint", leaked[0]?.slice(0, 200));
  const pg = req("node_modules/pg"); const pool = new pg.Pool({ connectionString: E.PG_URL });
  const sch = (await pool.query(`SELECT count(*) n FROM information_schema.tables WHERE table_schema='entity_registry'`)).rows[0].n;
  check(Number(sch) >= 4, `tables live in schema entity_registry (${sch})`);
  const ob = (await pool.query(`SELECT count(*) n FROM information_schema.tables WHERE table_schema='entity_registry' AND table_name='event_outbox'`)).rows[0].n;
  check(ob === "1", "entity_registry.event_outbox exists (api-core outbox)");
  await pool.end();
}

// ======================================================================================================================
// P5-04: the read side (D-P5-4) — Case360 v2 and Search from events, scope-filtered and audited.
async function readside() {
  const B = E.API_URL.replace(/\/+$/, "");
  const H = JSON.parse(fs.readFileSync(path.join(ROOT, "apps/cctns-simulator/data/ap-hierarchy.json"), "utf8")).nodes.filter((n) => n.cctns_ps_cd && n.level === "POLICE_STATION");
  const A = H[0], Bst = H.find((n) => n.path.split(".")[2] !== A.path.split(".")[2]);
  const distA = A.path.split(".").slice(0, 3).join("."), distB = Bst.path.split(".").slice(0, 3).join(".");
  const n = 710000 + Math.floor(Math.random() * 9000) * 10, F1 = n + 1, F2 = n + 2;
  const fir = (f, st, ver, seq) => envelope("cctns.fir.v1", "case-fir", `${f}:${ver}`, { fir_id: f, record_version: ver, change_seq: seq, change_type: ver === 1 ? "INSERT" : "UPDATE",
    fir_reg_num: `${st.cctns_ps_cd}/2026/${f}`, ps_cd: st.cctns_ps_cd, changed_at: new Date().toISOString(), source: { connector: "cctns", mode: "simulator" } }, [`ps:${st.cctns_ps_cd}`]);
  const T = { all: await mint("read-models", ["viewer"], ["ap"], "oracle.reader"), dA: await mint("read-models", ["viewer"], [distA], "oracle.da"),
    dB: await mint("read-models", ["viewer"], [distB], "oracle.db"), other: await mint("entity-registry", ["viewer"], ["ap"]) };
  check((await api(B, `/api/v1/case360/fir:${F1}`)).status === 401, "Case360 without a token -> 401");
  check((await api(B, `/api/v1/case360/fir:${F1}`, { token: T.other })).status === 401, "an entity-registry token -> 401");
  check((await api(B, "/health")).status === 200, "/health 200");

  await publish("cctns.fir.v1", fir(F1, A, 1, 1)); await publish("cctns.fir.v1", fir(F1, A, 2, 3)); await publish("cctns.fir.v1", fir(F2, Bst, 1, 2));
  const finding = randomUUID(), cn = `ORC-${n}`;
  await publish("forensic.finding.v1", envelope("forensic.finding.v1", "forensic", `${finding}:1`, { finding_id: finding, case_id: randomUUID(), case_number: cn, fir_id: F1,
    finding_type: "oracle_probe", severity: "high", confidence: 0.9, state: "CONFIRMED" }, [`ps:${A.cctns_ps_cd}`]));
  const person = `person:${n}01`, subj = `subject:oracle-${n}`, actor = `actor:oracle-${n}`;
  const fpHex = createHmac("sha256", "oracle").update(String(n)).digest("hex");
  await publish("entity.observed.v1", obsEnv({ service: "case-fir", recordId: person, version: 3, fp: { phone: [fpHex], national_id: [], handle: [], name_key: null, age_band: 30 }, keyId: "oracle-k1",
    nodes: [`ps:${A.cctns_ps_cd}`], contextRefs: [{ service: "case-fir", record_id: `fir:${F1}` }] }));
  const E1 = randomUUID(), E2 = randomUUID();
  const resolved = (id, ver, refs, method, merged) => envelope("entity.resolved.v1", "entity-registry", `${id}:${ver}`, { entity_id: id, entity_version: ver, entity_type: "person",
    resolution_method: method, confidence: method === "manual" ? 0.9 : 1, source_refs: refs, ...(merged ? { merged_entity_ids: merged } : {}) }, ["ap"]);
  await publish("entity.resolved.v1", resolved(E2, 1, [{ service: "dopams", record_id: subj }], "deterministic"));
  await publish("entity.resolved.v1", resolved(E1, 1, [{ service: "case-fir", record_id: person }], "deterministic"));
  await publish("entity.resolved.v1", resolved(E1, 2, [{ service: "case-fir", record_id: person }, { service: "dopams", record_id: subj }, { service: "social-media", record_id: actor }], "manual", [E2]));
  await publish("entity.resolved.v1", resolved(E1, 1, [{ service: "case-fir", record_id: person }], "deterministic")); // stale replay
  await publish("cctns.fir.v1", fir(F1, A, 1, 1)); // stale replay
  const L = randomUUID();
  await publish("entity.linked.v1", envelope("entity.linked.v1", "entity-registry", `${L}:1`, { link_id: L, link_version: 1, from_entity_id: E1, to_entity_id: randomUUID(),
    link_type: "same_as_candidate", status: "active", confidence: 0.5, basis_refs: [{ service: "case-fir", record_id: person }, { service: "dopams", record_id: `subject:oracle-${n}-x` }] }, ["ap"]));

  const c = await until(async () => { const r = await api(B, `/api/v1/case360/fir:${F1}`, { token: T.all }); const j = r.json;
    return r.status === 200 && j?.findings?.length && j?.persons?.[0]?.entity_id === E1 && j.persons[0].open_candidates === 1 ? j : null; }, 90000, 1500);
  const cj = c ?? (await api(B, `/api/v1/case360/fir:${F1}`, { token: T.all })).json;
  check(!!c, "Case360 for fir:<id> is built from the events (case, finding, person, entity, open candidate)", cj);
  if (c) {
    check(c.case360_version === "platform.case360.v2", "case360_version platform.case360.v2");
    check(c.case?.case_id === `fir:${F1}` && c.case.fir_id === F1 && c.case.record_version === 2 && c.case.ps_cd === A.cctns_ps_cd && c.case.fir_reg_num === `${A.cctns_ps_cd}/2026/${F1}` && c.case.last_change_type === "UPDATE",
      "case: fir_id, fir_reg_num, ps_cd, record_version 2 (a stale v1 replay ignored), last_change_type", c.case);
    const f = c.findings.find((x) => x.finding_id === finding);
    check(f && f.case_number === cn && f.finding_type === "oracle_probe" && f.severity === "high" && f.state === "CONFIRMED", "findings: the forensic finding on this FIR", c.findings);
    const p = c.persons.find((x) => x.source_ref?.record_id === person);
    const others = new Set((p?.other_records ?? []).map((x) => `${x.service}|${x.record_id}`));
    check(p && p.source_ref.service === "case-fir" && p.status === "active" && p.entity_id === E1 && others.has(`dopams|${subj}`) && others.has(`social-media|${actor}`) && others.size === 2,
      "persons: the accused with its confirmed entity and the other domains' records (entity v2 wins over a stale v1)", p);
    check(Array.isArray(c.degraded), "degraded is an array");
    check(!JSON.stringify(c).includes(fpHex), "Case360 carries no fingerprint");
  }
  check((await api(B, `/api/v1/case360/fir:${F1}`, { token: T.dB })).status === 404, "a district-B reader gets 404 for a district-A case");
  const rB = await api(B, `/api/v1/case360/fir:${F2}`, { token: T.dB });
  check(rB.status === 200 && rB.json?.case?.fir_id === F2, "a district-B reader reads the district-B case", rB.status);
  const nf = await api(B, `/api/v1/case360/fir:999999999`, { token: T.all });
  check(nf.status === 404 && nf.json?.error?.code === "CASE_NOT_FOUND", "unknown case -> 404 CASE_NOT_FOUND", nf.text.slice(0, 120));

  // Search
  const q = encodeURIComponent(`${A.cctns_ps_cd}/2026/${F1}`);
  const s1 = await until(async () => { const r = await api(B, `/api/v1/search?q=${q}`, { token: T.all }); return r.json?.results?.some((x) => x.kind === "fir" && x.case_id === `fir:${F1}`) ? r.json : null; }, 30000, 1500);
  check(!!s1, "search by FIR registration number finds the FIR (kind fir, case_id)");
  if (s1) { const h = s1.results.find((x) => x.case_id === `fir:${F1}`); check(typeof h.id === "string" && typeof h.title === "string" && typeof h.score === "number", "result {kind, id, title, case_id, score}", h); }
  const sB = await api(B, `/api/v1/search?q=${q}`, { token: T.dB });
  check(sB.status === 200 && !(sB.json?.results ?? []).some((x) => x.case_id === `fir:${F1}`), "search is scope-filtered: a district-B reader does not get the district-A FIR");
  const sA = await api(B, `/api/v1/search?q=${q}`, { token: T.dA });
  check((sA.json?.results ?? []).some((x) => x.case_id === `fir:${F1}`), "a district-A reader finds it");
  const s2 = await api(B, `/api/v1/search?q=${encodeURIComponent(cn)}&kind=finding`, { token: T.all });
  check((s2.json?.results ?? []).some((x) => x.kind === "finding" && x.id === finding), "search by case number with kind=finding finds the finding", s2.json);
  const s3 = await api(B, `/api/v1/search?q=${E1}&kind=entity`, { token: T.all });
  check((s3.json?.results ?? []).some((x) => x.kind === "entity" && (x.entity_id === E1 || x.id === E1)), "search kind=entity by entity id", s3.json);
  check((s3.json?.results ?? []).every((x) => x.kind === "entity"), "kind filter applies");
  for (const bad of ["", "q=", `q=${"a".repeat(101)}`, `q=x&limit=51`, "q=x&kind=person"]) check((await api(B, `/api/v1/search?${bad}`, { token: T.all })).status === 400, `search ${bad || "(no q)"} -> 400`);

  // reads are audited
  const aud = await readTopic("audit.event.v1", (s) => s.filter((m) => ["read-models", "search"].includes(m.env?.producer)).length >= 2, 60000);
  const mine = aud.filter((m) => ["read-models", "search"].includes(m.env?.producer));
  check(mine.length >= 2 && mine.every((m) => catalogue.validatePlatformEvent("audit.event.v1", m.env).ok), `Case360 reads and searches emit catalogue-valid audit.event.v1 (${mine.length})`);
  check(mine.some((m) => m.env.actor?.kind !== "service" && !["read-models", "search"].includes(m.env.actor?.sub)), "the audit actor is the reading officer, not the service", mine.map((m) => m.env.actor));
  const pg = req("node_modules/pg"); const pool = new pg.Pool({ connectionString: E.PG_URL });
  const sch = (await pool.query(`SELECT count(*) n FROM information_schema.tables WHERE table_schema='read_side'`)).rows[0].n;
  check(Number(sch) >= 3, `tables live in schema read_side (${sch})`);
  const tabs = (await pool.query(`SELECT table_name t FROM information_schema.tables WHERE table_schema='read_side' AND table_type='BASE TABLE' AND table_name NOT IN ('event_outbox','event_consumed')`)).rows;
  for (const { t } of tabs) { const r = (await pool.query(`SELECT count(*) n FROM read_side."${t}" x WHERE x::text LIKE $1`, [`%${fpHex}%`])).rows[0]; if (r.n !== "0") red(`read_side.${t} stores a fingerprint`); }
  ok(`read_side tables checked for fingerprints (${tabs.length})`);
  await pool.end();
}

// ======================================================================================================================
// P5-06: the one-URL stack — one person across CCTNS, DOPAMS and social media, officer-reviewed, Case360 and Search.
const psql = (db, sql) => execFileSync("sh", ["-c", `${E.PSQL_CMD} -d ${db} -v ON_ERROR_STOP=1 -qtA`], { input: sql, encoding: "utf8" }).trim();
async function journey() {
  const EDGE = E.EDGE_URL.replace(/\/+$/, "");
  const jar = new Map();
  const absorb = (res) => { for (const sc of res.headers.getSetCookie?.() ?? []) { const [pair, ...attrs] = sc.split(";").map((s) => s.trim()); const i = pair.indexOf("=");
    const name = pair.slice(0, i), value = pair.slice(i + 1); const p = (attrs.find((a) => /^path=/i.test(a)) ?? "Path=/").slice(5);
    if (!value || attrs.some((a) => /^max-age=0/i.test(a))) jar.delete(name); else jar.set(name, { value, path: p }); } };
  const texts = [];
  const call = async (p, { method = "GET", body } = {}) => {
    const h = { accept: "application/json" }; const ck = [...jar].filter(([, c]) => p.startsWith(c.path)).map(([k, c]) => `${k}=${c.value}`).join("; ");
    if (ck) h.cookie = ck; if (body !== undefined) h["content-type"] = "application/json";
    const res = await fetch(EDGE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" }); absorb(res);
    const text = await res.text(); texts.push(text); let json = null; try { json = JSON.parse(text); } catch { /* html */ } return { status: res.status, json, text };
  };
  let r = await call("/api/v1/platform/auth/login", { method: "POST", body: { username: E.ONE_URL_USER, password: E.ONE_URL_PASSWORD, totp: E.ONE_URL_OTP } });
  check(r.status === 200, "platform sign-in at the edge", r.status); if (r.status !== 200) return;
  for (const aud of ["dopams", "social-media", "entity-registry", "read-models"]) {
    r = await call("/api/v1/platform/auth/token", { method: "POST", body: { audience: aud } });
    check(r.status === 200 && jar.has(`pp_at_${aud}`), `access cookie for ${aud}`, r.text.slice(0, 120));
  }
  { const x = await call("/"); check(x.status === 200 && /<html/i.test(x.text), "platform-web shell served at the edge", x.status); }

  // 1. a FIR whose accused has a mobile number
  let out = ""; try { out = execFileSync("sh", ["-c", E.FIR_INJECT_CMD], { encoding: "utf8", timeout: 300000 }); } catch (e) { red(`FIR inject hook failed: ${String(e.stderr ?? e).slice(0, 300)}`); }
  const firs = [...out.matchAll(/^COMMITTED (\d+) (\d+)$/gm)].map((m) => Number(m[1]));
  check(firs.length >= 1, `FIR inject committed (${firs.length})`); if (!firs.length) return;
  const row = psql("cctns_sim", `SELECT fp.fir_id||'|'||p.person_id||'|'||p.mobile_no||'|'||coalesce(p.name_en,'')||'|'||f.fir_reg_num FROM cctns.t_fir_person fp JOIN cctns.t_person p USING (person_id)
    JOIN cctns.t_fir_registration f ON f.fir_id=fp.fir_id WHERE fp.fir_id IN (${firs.join(",")}) AND fp.role_cd='ACC' AND p.mobile_no ~ '^[6-9][0-9]{9}$' ORDER BY fp.fir_id LIMIT 1`);
  check(!!row, "an injected FIR has an accused person with a valid mobile number (inject.ts, D-P5-6)"); if (!row) return;
  const [firId, personId, mobile, accName, regNum] = row.split("|");
  const PSRC = { service: "case-fir", record_id: `person:${personId}` };
  const obs = await readTopic("entity.observed.v1", (s) => s.some((m) => m.env?.data?.source_key === `case-fir:person:${personId}`), 180000);
  const om = obs.find((m) => m.env?.data?.source_key === `case-fir:person:${personId}`);
  check(om && catalogue.validatePlatformEvent("entity.observed.v1", om.env).ok && om.env.data.fingerprints.phone.length === 1, "stack: case-fir observed the accused with one phone fingerprint", om?.env?.data);

  // 2. DOPAMS subject with that mobile and a handle; 3. social actor with that handle
  const sfx = randomBytes(3).toString("hex"); const handle = `oracle_j_${sfx}`, subjName = `Oracle Journey ${sfx}`;
  r = await call("/api/dopams/v1/subjects", { method: "POST", body: { fullName: subjName, mobileNumbers: [mobile], socialHandles: [{ platform: "x", handle }] } });
  const sj = r.json ?? {}; const subjectId = sj.subject?.subject_id ?? sj.subject_id ?? sj.subject?.id ?? sj.id;
  check(r.status === 201 && !!subjectId, "DOPAMS subject created through the edge", r.text.slice(0, 200));
  r = await call("/api/social-media/v1/actors", { method: "POST", body: { platform: "x", handle, display_name: `oracle ${sfx}` } });
  const actorId = r.json?.actor_id;
  check(r.status === 201 && !!actorId, "social-media actor created through POST /api/v1/actors", r.text.slice(0, 200));
  if (!subjectId || !actorId) return;
  const DSRC = { service: "dopams", record_id: `subject:${subjectId}` }, SSRC = { service: "social-media", record_id: `actor:${actorId}` };
  const bs = (s) => call(`/api/entity-registry/v1/entities/by-source/${s.service}/${encodeURIComponent(s.record_id)}`);
  const three = await until(async () => { const x = [await bs(PSRC), await bs(DSRC), await bs(SSRC)]; return x.every((y) => y.status === 200) ? x.map((y) => y.json) : null; }, 180000, 3000);
  check(!!three, "the registry resolves all three source records"); if (!three) return;
  check(new Set(three.map((e) => e.entity_id)).size === 3, "4. three separate entities — nothing merged automatically (OD-1)", three.map((e) => e.entity_id));
  const key = (s) => `${s.service}|${s.record_id}`;
  const pairOf = (c) => new Set([...(c.records_a ?? []), ...(c.records_b ?? [])].map(key));
  const cand = async (a, b) => until(async () => ((await call("/api/entity-registry/v1/candidates")).json?.candidates ?? []).find((c) => c.status === "open" && pairOf(c).has(key(a)) && pairOf(c).has(key(b))), 90000, 2000);
  const c1 = await cand(PSRC, DSRC); check(c1?.basis?.includes("phone"), "candidate case-fir ~ dopams on the phone fingerprint", c1);
  if (!c1) return;
  r = await call(`/api/entity-registry/v1/candidates/${c1.candidate_id}/accept`, { method: "POST", body: { reason: "journey: same mobile" } });
  const merge1 = r.json?.merge_id; check(r.status === 200 && merge1, "5. officer accepts case-fir ~ dopams", r.text.slice(0, 200));
  const c2 = await cand(SSRC, DSRC); check(c2?.basis?.includes("handle"), "candidate social-media ~ (merged) entity on the handle fingerprint", c2);
  if (c2) { r = await call(`/api/entity-registry/v1/candidates/${c2.candidate_id}/accept`, { method: "POST", body: { reason: "journey: same handle" } }); check(r.status === 200, "officer accepts the social-media candidate"); }
  const one = await until(async () => { const x = [await bs(PSRC), await bs(DSRC), await bs(SSRC)].map((y) => y.json); return new Set(x.map((e) => e?.entity_id)).size === 1 ? x[0] : null; }, 30000, 1500);
  const svcs = new Set((one?.records ?? []).map((x) => x.service));
  check(one && svcs.has("case-fir") && svcs.has("dopams") && svcs.has("social-media"), "6. ADR exit: one person id resolves across case-fir (CCTNS), dopams and social-media", one);

  // 7. Case360 and Search
  const c360 = await until(async () => { const x = await call(`/api/read-models/v1/case360/fir:${firId}`); const p = x.json?.persons?.find((q) => q.source_ref?.record_id === PSRC.record_id);
    const o = new Set((p?.other_records ?? []).map(key)); return p && p.entity_id === one?.entity_id && o.has(key(DSRC)) && o.has(key(SSRC)) ? x.json : null; }, 120000, 3000);
  check(!!c360, "Case360 for the FIR shows the accused linked to the DOPAMS subject and the social actor", (await call(`/api/read-models/v1/case360/fir:${firId}`)).text.slice(0, 400));
  const s = await until(async () => ((await call(`/api/read-models/v1/search?q=${encodeURIComponent(regNum)}`)).json?.results ?? []).find((x) => x.case_id === `fir:${firId}`), 60000, 2000);
  check(!!s, "Search finds the FIR by its registration number");

  // 8. revert
  r = await call(`/api/entity-registry/v1/merges/${merge1}/revert`, { method: "POST", body: { reason: "journey: revert" } });
  check(r.status === 200, "officer reverts the first merge", r.text.slice(0, 200));
  const split = await until(async () => { const a = (await bs(PSRC)).json?.entity_id, d = (await bs(DSRC)).json?.entity_id; return a && d && a !== d; }, 30000, 1500);
  check(!!split, "after revert the dopams subject is its own entity again");

  // 9. no raw identifier anywhere on the registry / read side or in any observation
  const raws = [mobile, handle, subjName, accName].filter((x) => x && x.length >= 5);
  const re = raws.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/'/g, "''")).join("|");
  for (const db of ["entity_registry", "read_side"]) {
    const tabs = psql(db, `SELECT table_schema||'.'||table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_type='BASE TABLE'`).split("\n").filter(Boolean);
    check(tabs.length > 0, `${db}: tables found (${tabs.length})`);
    const hits = tabs.filter((t) => psql(db, `SELECT count(*) FROM ${t} x WHERE x::text ~* '${re}'`) !== "0");
    check(hits.length === 0, `${db}: no raw mobile, handle or name in any table`, hits);
  }
  for (const db of ["case_fir", "dopams", "social_media"]) {
    const sch = psql(db, `SELECT table_schema FROM information_schema.tables WHERE table_name='event_outbox' ORDER BY table_schema LIMIT 1`);
    const n = psql(db, `SELECT count(*) FROM ${sch}.event_outbox WHERE topic='entity.observed.v1'`);
    const bad = psql(db, `SELECT count(*) FROM ${sch}.event_outbox WHERE topic='entity.observed.v1' AND envelope::text ~* '${re}'`);
    check(Number(n) >= 1 && bad === "0", `${db}: ${n} entity.observed.v1 outbox rows, none with a raw value`);
  }
  const allObs = await readTopic("entity.observed.v1", () => false, 8000);
  check(!allObs.some((m) => raws.some((v) => m.raw.toLowerCase().includes(v.toLowerCase()))), `no raw value in any of ${allObs.length} entity.observed.v1 messages`);
  const fpj = om?.env?.data?.fingerprints?.phone?.[0];
  check(!!fpj && !texts.some((t) => t.includes(fpj)), "no registry or read-side response carries the accused's phone fingerprint");
  const aud = await readTopic("audit.event.v1", (x) => x.some((m) => m.env?.producer === "entity-registry" && m.env.data?.action === "entity.merge.revert"), 60000);
  check(aud.some((m) => m.env?.producer === "entity-registry" && m.env.data?.action === "entity.merge"), "stack: merges audited by entity-registry");
  check(aud.some((m) => ["read-models", "search"].includes(m.env?.producer)), "stack: Case360 / Search reads audited");
}

const mode = process.argv[2];
const run = { keygen, topics, chassis, fir, registry, readside, journey }[mode];
if (!run) { console.error("usage: _entity_probe.mjs keygen|topics|chassis|fir|registry|readside|journey"); process.exit(2); }
run().catch((e) => red(`probe crashed: ${e?.stack ?? e}`)).finally(async () => { await producer?.disconnect().catch(() => undefined); process.exit(fail); });
