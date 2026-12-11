#!/usr/bin/env node
// Oracle-owned probe of the ADR-006 Phase 4 event backbone (D-P4-1..4, D-P4-6). Run by p5-0N.sh (carried from Phase 4), never by the agent's
// tests. Every expectation below is the contract written in docs/spec/adr006-p4/phased-plan.yaml; envelopes are
// validated with the catalogue's own validator (packages/api-integrations), not with the code under test.
//   node _events_probe.mjs chassis   PG_URL KAFKA_BROKERS PUBSUB_EMULATOR_HOST PUBSUB_PROJECT_ID
//   node _events_probe.mjs fir       KAFKA_BROKERS PG_URL(case-fir db) EXPECT_FIRS=<id:ver,...> LAST_SEQ=<n>
//   node _events_probe.mjs journey   KAFKA_BROKERS PSQL_CMD FIR_INJECT_CMD (one-URL stack, D-P4-6)
import { createRequire } from "node:module";
import { randomUUID, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
const req = (p) => require(path.join(ROOT, p));
const pg = req("node_modules/pg");
const { Kafka, logLevel } = req("node_modules/kafkajs");
const catalogue = req("packages/api-integrations/dist/platform-catalogue/index.js");

let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (c, m, extra = "") => (c ? ok(m) : red(extra ? `${m} (${extra})` : m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hdr = (h, k) => (h?.[k] == null ? undefined : Buffer.isBuffer(h[k]) ? h[k].toString() : String(h[k]));
async function attempt(label, fn) { try { return await fn(); } catch (e) { red(`${label} threw: ${e?.message ?? e}`); return undefined; } }

const firData = (firId, ver = 1, seq = 1) => ({
  fir_id: firId, record_version: ver, change_seq: seq, change_type: ver === 1 ? "INSERT" : "UPDATE",
  fir_reg_num: `0412/2026/${String(firId).slice(-4)}`, ps_cd: "PS0412", changed_at: new Date().toISOString(),
  source: { connector: "cctns", mode: "simulator" },
});
const envArgs = (firId, ver = 1, seq = 1) => ({
  topic: "cctns.fir.v1", producer: "case-fir", eventKey: `${firId}:${ver}`, data: firData(firId, ver, seq),
  actor: { sub: "case-fir", kind: "service" }, scope: { tenant: "ap-police", nodes: ["ps:PS0412"] },
  correlationId: randomBytes(16).toString("hex"), dataClassification: "synthetic",
});

// ---- Kafka reader (oracle side) ----
function kafka() { return new Kafka({ clientId: `oracle-${process.pid}`, brokers: process.env.KAFKA_BROKERS.split(","), logLevel: logLevel.NOTHING, retry: { retries: 3 } }); }
async function ensureTopics(topics) {
  const admin = kafka().admin(); await admin.connect();
  try { await admin.createTopics({ topics: topics.map((topic) => ({ topic, numPartitions: 1, replicationFactor: 1 })), waitForLeaders: true }); }
  finally { await admin.disconnect(); }
}
/** Read `topic` from the beginning until `done(messages)` or timeout; returns the messages seen. */
async function readTopic(topic, done, timeoutMs = 60000) {
  await ensureTopics([topic]);
  const c = kafka().consumer({ groupId: `oracle-${randomUUID()}` }); const seen = [];
  await c.connect(); await c.subscribe({ topic, fromBeginning: true });
  let resolve; const finished = new Promise((r) => (resolve = r));
  await c.run({ eachMessage: async ({ message }) => {
    let env = null; try { env = JSON.parse(message.value.toString()); } catch { /* not JSON */ }
    seen.push({ key: message.key?.toString(), headers: message.headers, value: message.value, env });
    if (done(seen)) resolve();
  } });
  await Promise.race([finished, sleep(timeoutMs)]);
  await c.disconnect().catch(() => undefined);
  return seen;
}

// ======================================================================================================================
async function chassis() {
  // EVENTS_MODULE: planning-time validation only (a reference implementation); the oracle never sets it.
  const core = process.env.EVENTS_MODULE ? require(process.env.EVENTS_MODULE) : req("packages/api-core/dist/index.js");
  const names = ["buildEnvelope", "validatePlatformEvent", "EventContractError", "outboxDdl", "enqueueEvent", "createOutboxRelay",
    "kafkaTransport", "pubsubTransport", "memoryTransport", "transportFromEnv", "createEventConsumer", "runKafkaConsumer", "registerPubSubPush"];
  for (const n of names) check(typeof core[n] === "function", `@puda/api-core exports ${n}`);
  if (fail) return;

  // 1. envelope
  const env1 = core.buildEnvelope(envArgs(900001));
  check(UUID.test(env1.event_id), "buildEnvelope: fresh uuid event_id");
  check(catalogue.validatePlatformEvent("cctns.fir.v1", env1).ok, "buildEnvelope output passes the catalogue validator", JSON.stringify(catalogue.validatePlatformEvent("cctns.fir.v1", env1)));
  check(env1.schema === "cctns.fir.v1" && env1.producer === "case-fir" && env1.event_key === "900001:1", "envelope schema/producer/event_key");
  check(core.buildEnvelope(envArgs(900001)).event_id !== env1.event_id, "event_id differs per call");
  let threw = null; try { core.buildEnvelope({ ...envArgs(900002), data: { fir_id: "x" } }); } catch (e) { threw = e; }
  check(threw instanceof core.EventContractError && threw.code === "EVENT_CONTRACT_INVALID", "invalid data -> EventContractError EVENT_CONTRACT_INVALID", String(threw?.code ?? threw));
  threw = null; try { core.validatePlatformEvent("cctns.fir.v1", { ...env1, producer: undefined }); } catch (e) { threw = e; }
  check(threw?.code === "EVENT_CONTRACT_INVALID", "validatePlatformEvent throws on a missing envelope field");

  // 2. outbox DDL + enqueue in the caller's transaction
  const pool = new pg.Pool({ connectionString: process.env.PG_URL, max: 6 });
  const S = "oracle_evt";
  await pool.query(`DROP SCHEMA IF EXISTS ${S} CASCADE; CREATE SCHEMA ${S}; CREATE TABLE ${S}.side_effect (event_key text PRIMARY KEY, n int NOT NULL DEFAULT 1)`);
  const ddl = core.outboxDdl(S);
  check(typeof ddl === "string" && /event_outbox/.test(ddl) && /event_consumed/.test(ddl), "outboxDdl(schema) returns SQL for event_outbox + event_consumed");
  await attempt("outboxDdl apply", () => pool.query(ddl));
  await attempt("outboxDdl apply twice (idempotent)", () => pool.query(ddl));
  const cols = (await pool.query(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema=$1`, [S])).rows;
  const has = (t, c) => cols.some((r) => r.table_name === t && r.column_name === c);
  for (const c of ["id", "event_id", "topic", "event_key", "ordering_key", "envelope", "created_at", "published_at", "attempts", "last_error"]) check(has("event_outbox", c), `event_outbox.${c}`);
  for (const c of ["consumer", "topic", "event_key", "event_id", "consumed_at"]) check(has("event_consumed", c), `event_consumed.${c}`);

  const inTx = async (fn, commit = true) => { const c = await pool.connect(); try { await c.query("BEGIN"); const r = await fn(c); await c.query(commit ? "COMMIT" : "ROLLBACK"); return r; } finally { c.release(); } };
  const count = async (where = "true", params = []) => Number((await pool.query(`SELECT count(*) n FROM ${S}.event_outbox WHERE ${where}`, params)).rows[0].n);
  await inTx((c) => core.enqueueEvent(c, core.buildEnvelope(envArgs(910001)), { schema: S }), false);
  check(await count() === 0, "enqueueEvent in a rolled-back transaction leaves no row");
  const ins1 = await inTx((c) => core.enqueueEvent(c, core.buildEnvelope(envArgs(910001)), { schema: S }));
  const ins2 = await inTx((c) => core.enqueueEvent(c, core.buildEnvelope(envArgs(910001)), { schema: S }));
  check(ins1 === true && ins2 === false && await count() === 1, "enqueueEvent: same (topic, event_key) stored once (true, then false)", `${ins1} ${ins2}`);
  const row = (await pool.query(`SELECT ordering_key, published_at, attempts FROM ${S}.event_outbox`)).rows[0];
  check(row?.ordering_key === "910001" && row.published_at === null && Number(row.attempts) === 0, "ordering_key = catalogue key value (data.fir_id) as text; unpublished", JSON.stringify(row));

  // 3. relay: order, per-key blocking on failure, retry
  await pool.query(`TRUNCATE ${S}.event_outbox`);
  for (const [id, v] of [[920001, 1], [920001, 2], [920002, 1]]) await inTx((c) => core.enqueueEvent(c, core.buildEnvelope(envArgs(id, v, v)), { schema: S }));
  const sent = []; let failKey = "920001";
  const flaky = { async publish(topic, messages) { for (const m of messages) { if (m.orderingKey === failKey) throw new Error("oracle transport down"); sent.push({ topic, ...m }); } }, async ensureTopics() {}, async close() {} };
  const relay = core.createOutboxRelay({ pool, transport: flaky, schema: S, batchSize: 50, maxAttempts: 10 });
  const r1 = await attempt("relay.sweep (failing key)", () => relay.sweep());
  const st = (await pool.query(`SELECT event_key, published_at IS NOT NULL p, attempts, last_error FROM ${S}.event_outbox ORDER BY id`)).rows;
  check(st[0] && !st[0].p && Number(st[0].attempts) === 1 && /oracle transport down/.test(st[0].last_error ?? ""), "failed publish: attempts=1, last_error stored, row unpublished", JSON.stringify(st[0]));
  check(st[1] && !st[1].p && Number(st[1].attempts) === 0, "later row of the same ordering key skipped in that sweep (per-key order)", JSON.stringify(st[1]));
  check(st[2]?.p === true, "row of another key published despite the failure");
  check(r1 && r1.published === 1 && r1.failed === 1, "sweep() returns {published:1, failed:1}", JSON.stringify(r1));
  failKey = null;
  const r2 = await attempt("relay.sweep (recovered)", () => relay.sweep());
  check(r2?.published === 2 && await count("published_at IS NULL") === 0, "recovered sweep publishes the held rows", JSON.stringify(r2));
  const keyOrder = sent.filter((m) => m.orderingKey === "920001").map((m) => JSON.parse(m.value.toString()).event_key);
  check(JSON.stringify(keyOrder) === JSON.stringify(["920001:1", "920001:2"]), "per-key publish order = enqueue order", JSON.stringify(keyOrder));
  const m0 = sent[0];
  check(m0 && Buffer.isBuffer(m0.value) && m0.key === m0.orderingKey && hdr(m0.headers, "event_id") && hdr(m0.headers, "schema") === "cctns.fir.v1" && hdr(m0.headers, "producer") === "case-fir" && hdr(m0.headers, "correlation_id"),
    "message: value Buffer, key = ordering key, headers schema/producer/event_id/correlation_id", JSON.stringify({ key: m0?.key, headers: m0?.headers }));
  check((await attempt("relay.sweep (empty)", () => relay.sweep()))?.published === 0, "sweep with nothing pending publishes 0");

  // 4. memory transport + transportFromEnv
  const mem = core.memoryTransport();
  await mem.publish("cctns.fir.v1", [{ key: "1", orderingKey: "1", value: Buffer.from("{}"), headers: {} }]);
  check(Array.isArray(mem.published) && mem.published.length === 1 && mem.published[0].topic === "cctns.fir.v1", "memoryTransport records published messages (.published[{topic,...}])");
  const fe = core.transportFromEnv({ EVENT_TRANSPORT: "memory" });
  check(fe && typeof fe.publish === "function", "transportFromEnv(EVENT_TRANSPORT=memory)");

  // 5. consumer base: processed / duplicate / rollback + DLQ / invalid envelope
  const dlqSent = [];
  const dlq = { async publish(topic, messages) { for (const m of messages) dlqSent.push({ topic, ...m }); }, async ensureTopics() {}, async close() {} };
  let calls = 0; let mode = "ok";
  const consumer = core.createEventConsumer({ consumer: "oracle-consumer", pool, schema: S, maxAttempts: 3, dlq,
    async handle(envelope, client) { calls++; await client.query(`INSERT INTO ${S}.side_effect (event_key) VALUES ($1) ON CONFLICT (event_key) DO UPDATE SET n = ${S}.side_effect.n + 1`, [envelope.event_key]); if (mode === "throw") throw new Error("oracle handler failure"); } });
  const e1 = core.buildEnvelope(envArgs(930001));
  check(await attempt("handleMessage", () => consumer.handleMessage(Buffer.from(JSON.stringify(e1)))) === "processed", "handleMessage(Buffer) -> processed");
  check(await attempt("handleMessage again", () => consumer.handleMessage(JSON.stringify({ ...e1, event_id: randomUUID() }))) === "duplicate" && calls === 1, "same (topic, event_key) again -> duplicate, handler not called");
  const n1 = (await pool.query(`SELECT n FROM ${S}.side_effect WHERE event_key='930001:1'`)).rows[0]?.n;
  check(Number(n1) === 1, "handler effect applied exactly once");
  mode = "throw"; calls = 0;
  const e2 = core.buildEnvelope(envArgs(930002));
  check(await attempt("handleMessage (throwing)", () => consumer.handleMessage(e2)) === "dead-lettered" && calls === 3, `throwing handler retried maxAttempts=3 then dead-lettered (calls=${calls})`);
  check((await pool.query(`SELECT count(*) n FROM ${S}.side_effect WHERE event_key='930002:1'`)).rows[0].n === "0", "a failed attempt rolls back the handler's writes");
  check((await pool.query(`SELECT count(*) n FROM ${S}.event_consumed WHERE event_key='930002:1'`)).rows[0].n === "0", "a dead-lettered event is not marked consumed");
  const d = dlqSent.find((m) => JSON.parse(m.value.toString()).event_key === "930002:1");
  check(d?.topic === "cctns.fir.v1.dlq" && /oracle handler failure/.test(hdr(d.headers, "error") ?? "") && hdr(d.headers, "attempts") === "3", "DLQ: <topic>.dlq with headers error + attempts", JSON.stringify({ topic: d?.topic, headers: d?.headers }));
  calls = 0;
  check(await attempt("handleMessage (invalid)", () => consumer.handleMessage({ ...e2, event_key: "930003:1", data: { fir_id: "bad" } })) === "dead-lettered" && calls === 0, "invalid envelope -> dead-lettered without calling the handler");
  const badDlq = { async publish() { throw new Error("dlq down"); }, async ensureTopics() {}, async close() {} };
  const c2 = core.createEventConsumer({ consumer: "oracle-c2", pool, schema: S, maxAttempts: 1, dlq: badDlq, async handle() { throw new Error("x"); } });
  let dthrew = false; try { await c2.handleMessage(core.buildEnvelope(envArgs(930004))); } catch { dthrew = true; }
  check(dthrew, "DLQ publish failure throws (message not acknowledged)");

  // 6. Kafka round trip: relay -> kafkaTransport -> broker -> runKafkaConsumer
  await pool.query(`TRUNCATE ${S}.event_outbox, ${S}.event_consumed, ${S}.side_effect`);
  const kt = core.kafkaTransport({ brokers: process.env.KAFKA_BROKERS.split(","), clientId: "oracle-relay" });
  await attempt("kafkaTransport.ensureTopics", () => kt.ensureTopics(["cctns.fir.v1", "cctns.fir.v1.dlq"]));
  const kEnv = core.buildEnvelope(envArgs(940001));
  await inTx((c) => core.enqueueEvent(c, kEnv, { schema: S }));
  const kr = await attempt("relay sweep via kafka", () => core.createOutboxRelay({ pool, transport: kt, schema: S }).sweep());
  check(kr?.published === 1, "relay published through kafkaTransport");
  const kseen = await readTopic("cctns.fir.v1", (s) => s.some((m) => m.env?.event_id === kEnv.event_id), 30000);
  const km = kseen.find((m) => m.env?.event_id === kEnv.event_id);
  check(km && km.key === "940001" && hdr(km.headers, "event_id") === kEnv.event_id && catalogue.validatePlatformEvent("cctns.fir.v1", km.env).ok, "Kafka message: key = fir_id, event_id header, catalogue-valid envelope");
  mode = "ok"; calls = 0;
  const kc = core.createEventConsumer({ consumer: "oracle-kafka", pool, schema: S, dlq: kt, async handle(e, c) { calls++; await c.query(`INSERT INTO ${S}.side_effect (event_key) VALUES ($1) ON CONFLICT DO NOTHING`, [e.event_key]); } });
  const runner = await attempt("runKafkaConsumer", () => core.runKafkaConsumer(kc, { brokers: process.env.KAFKA_BROKERS.split(","), groupId: `oracle-${randomUUID()}`, topics: ["cctns.fir.v1"] }));
  let got = false; for (let i = 0; i < 40 && !got; i++) { got = (await pool.query(`SELECT 1 FROM ${S}.side_effect WHERE event_key='940001:1'`)).rowCount === 1; if (!got) await sleep(500); }
  check(got, "runKafkaConsumer delivered the event to the consumer's handler");
  check(runner && typeof runner.stop === "function", "runKafkaConsumer returns {stop()}");
  await runner?.stop?.().catch(() => undefined); await kt.close().catch(() => undefined);

  // 7. Pub/Sub emulator round trip with ordering keys
  const proj = process.env.PUBSUB_PROJECT_ID; const host = `http://${process.env.PUBSUB_EMULATOR_HOST}`;
  const pt = core.pubsubTransport({ projectId: proj });
  await attempt("pubsubTransport.ensureTopics", () => pt.ensureTopics(["cctns.fir.v1"]));
  const sub = `oracle-sub-${process.pid}`;
  const sres = await fetch(`${host}/v1/projects/${proj}/subscriptions/${sub}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ topic: `projects/${proj}/topics/cctns.fir.v1`, enableMessageOrdering: true }) });
  check(sres.ok, "ensureTopics created the Pub/Sub topic (subscription attaches)", `status ${sres.status}`);
  await pool.query(`TRUNCATE ${S}.event_outbox`);
  const pEnv = [core.buildEnvelope(envArgs(950001, 1, 1)), core.buildEnvelope(envArgs(950001, 2, 2))];
  for (const e of pEnv) await inTx((c) => core.enqueueEvent(c, e, { schema: S }));
  const pr = await attempt("relay sweep via pubsub", () => core.createOutboxRelay({ pool, transport: pt, schema: S }).sweep());
  check(pr?.published === 2, "relay published through pubsubTransport");
  let pulled = [];
  for (let i = 0; i < 20 && pulled.length < 2; i++) {
    const r = await fetch(`${host}/v1/projects/${proj}/subscriptions/${sub}:pull`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxMessages: 10 }) });
    pulled = pulled.concat((await r.json()).receivedMessages ?? []);
    if (pulled.length < 2) await sleep(500);
  }
  const penv = pulled.map((m) => ({ m: m.message, env: JSON.parse(Buffer.from(m.message.data, "base64").toString()) }));
  check(penv.length === 2 && penv.every((p) => p.m.orderingKey === "950001" && p.m.attributes?.event_id === p.env.event_id && p.m.attributes?.schema === "cctns.fir.v1" && catalogue.validatePlatformEvent("cctns.fir.v1", p.env).ok),
    "Pub/Sub messages: orderingKey = fir_id, attributes event_id/schema, data = catalogue-valid envelope", JSON.stringify(pulled.map((p) => ({ k: p.message.orderingKey, a: p.message.attributes }))));
  check(JSON.stringify(penv.map((p) => p.env.event_key)) === JSON.stringify(["950001:1", "950001:2"]), "Pub/Sub per-key order preserved");
  await pt.close?.().catch(() => undefined);

  // 8. Pub/Sub push handler (OIDC)
  const Fastify = req("node_modules/fastify");
  const app = Fastify({ logger: false });
  calls = 0; const seenAud = [];
  const pc = core.createEventConsumer({ consumer: "oracle-push", pool, schema: S, dlq, async handle(e, c) { calls++; await c.query(`INSERT INTO ${S}.side_effect (event_key) VALUES ($1) ON CONFLICT DO NOTHING`, [e.event_key]); } });
  await attempt("registerPubSubPush", () => core.registerPubSubPush(app, pc, { path: "/internal/events/oracle", audience: "https://oracle.example/push",
    async verifyToken(token, audience) { seenAud.push(audience); if (token !== "good-oidc") throw new Error("bad token"); return { email: "push@oracle.iam.gserviceaccount.com" }; } }));
  await app.ready();
  const pe = core.buildEnvelope(envArgs(960001));
  const body = { message: { data: Buffer.from(JSON.stringify(pe)).toString("base64"), attributes: { event_id: pe.event_id }, messageId: "1" }, subscription: `projects/${proj}/subscriptions/x` };
  const inj = (auth, payload = body) => app.inject({ method: "POST", url: "/internal/events/oracle", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, payload });
  check((await inj(null)).statusCode === 401, "push without bearer -> 401");
  check((await inj("Bearer wrong")).statusCode === 401 && calls === 0, "push with an invalid OIDC token -> 401, handler not called");
  check(seenAud.includes("https://oracle.example/push"), "verifyToken called with the configured audience");
  check((await inj("Bearer good-oidc", { nope: 1 })).statusCode === 400, "push with a non-Pub/Sub body -> 400");
  check((await inj("Bearer good-oidc")).statusCode === 204 && calls === 1, "valid push -> 204, handler called");
  check((await inj("Bearer good-oidc")).statusCode === 204 && calls === 1, "redelivered push -> 204 duplicate, handler not called again");
  const bad = { ...body, message: { ...body.message, data: Buffer.from(JSON.stringify({ ...pe, event_key: "960002:1", data: {} })).toString("base64") } };
  check((await inj("Bearer good-oidc", bad)).statusCode === 204, "push of an invalid envelope -> 204 (dead-lettered, not retried)");
  await app.close();
  await pool.query(`DROP SCHEMA ${S} CASCADE`); await pool.end();
}

// ======================================================================================================================
// P4-02: case-fir container polled the oracle CCTNS stub; envelopes on Kafka and cursor advanced with the outbox.
async function fir() {
  const expect = process.env.EXPECT_FIRS.split(",").map((s) => s.split(":").map(Number));
  const seen = await readTopic("cctns.fir.v1", (s) => expect.every(([f, v]) => s.some((m) => m.env?.data?.fir_id === f && m.env?.data?.record_version === v)), 90000);
  for (const [f, v] of expect) {
    const m = seen.find((x) => x.env?.data?.fir_id === f && x.env?.data?.record_version === v);
    check(!!m, `cctns.fir.v1 for FIR ${f} v${v} on Kafka`);
    if (!m) continue;
    const val = catalogue.validatePlatformEvent("cctns.fir.v1", m.env);
    check(val.ok, `FIR ${f} v${v}: catalogue-valid platform envelope`, val.errors);
    check(m.env.event_key === `${f}:${v}` && m.env.producer === "case-fir" && m.env.actor?.sub === "case-fir" && m.key === String(f), `FIR ${f} v${v}: event_key, producer, actor, message key`);
    check(Array.isArray(m.env.scope?.nodes) && m.env.scope.nodes.some((n) => n.includes(m.env.data.ps_cd)), `FIR ${f} v${v}: scope names the police station`, JSON.stringify(m.env.scope));
  }
  const dup = new Map(); for (const m of seen) if (m.env?.event_key) dup.set(m.env.event_key, (dup.get(m.env.event_key) ?? 0) + 1);
  check([...dup.values()].every((n) => n === 1), "no envelope published twice for the same event_key", JSON.stringify([...dup].filter(([, n]) => n > 1)));
  const pool = new pg.Pool({ connectionString: process.env.PG_URL });
  const t = (await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='case_fir'`)).rows.map((r) => r.table_name);
  for (const n of ["connector_cursor", "connector_dead_letter", "event_outbox", "event_consumed"]) check(t.includes(n), `case_fir.${n} exists`);
  if (t.includes("event_outbox")) {
    const o = (await pool.query(`SELECT count(*) FILTER (WHERE published_at IS NULL) un, count(*) n FROM case_fir.event_outbox WHERE topic='cctns.fir.v1'`)).rows[0];
    check(Number(o.n) >= expect.length && o.un === "0", `case_fir.event_outbox holds the FIR envelopes, all published (${o.n})`);
  }
  if (t.includes("connector_cursor")) {
    const c = (await pool.query(`SELECT * FROM case_fir.connector_cursor`)).rows;
    check(c.length >= 1 && c.some((r) => String(r.cursor_value) === process.env.LAST_SEQ), `connector_cursor.cursor_value advanced to the last change_seq ${process.env.LAST_SEQ}`, JSON.stringify(c));
  }
  await pool.end();
}

// ======================================================================================================================
// P4-06: the running one-URL stack (EVENT_TRANSPORT=kafka) — FIR, finding and audit journeys.
const psql = (db, sql) => execFileSync("sh", ["-c", `${process.env.PSQL_CMD} -d ${db} -v ON_ERROR_STOP=1 -qtA`], { input: sql, encoding: "utf8" }).trim();
async function journey() {
  // FIR: inject through the simulator, observe envelopes, then kavach analytics rows.
  let out = ""; try { out = execFileSync("sh", ["-c", process.env.FIR_INJECT_CMD], { encoding: "utf8", timeout: 300000 }); } catch (e) { red(`FIR inject hook failed: ${String(e.stderr ?? e).slice(0, 300)}`); }
  const committed = [...out.matchAll(/^COMMITTED (\d+) (\d+)$/gm)].map((m) => [Number(m[1]), Number(m[2])]);
  check(committed.length >= 2, `FIR inject hook committed changes (${committed.length})`);
  if (committed.length) {
    const seen = await readTopic("cctns.fir.v1", (s) => committed.every(([f, v]) => s.some((m) => m.env?.data?.fir_id === f && m.env?.data?.record_version >= v)), 180000);
    for (const [f, v] of committed) {
      const m = seen.find((x) => x.env?.data?.fir_id === f && x.env?.data?.record_version >= v);
      check(m && catalogue.validatePlatformEvent("cctns.fir.v1", m.env).ok && m.env.producer === "case-fir", `stack: cctns.fir.v1 envelope for FIR ${f} from case-fir`);
    }
    const ids = committed.map(([f]) => f).join(",");
    let n = 0; for (let i = 0; i < 90 && n < committed.length; i++) { n = Number(psql("kavach", `SELECT count(DISTINCT fir_id) FROM analytics.fir_event WHERE fir_id IN (${ids})`)); if (n < committed.length) await sleep(2000); }
    check(n === committed.length, `stack: kavach worker applied every injected FIR to analytics.fir_event (${n}/${committed.length})`);
    const legacy = psql("kavach", `SELECT count(*) FROM kavach.connector_cursor WHERE updated_at > now() - interval '30 minutes'`);
    check(legacy === "0", "stack: kavach no longer advances its own CCTNS cursor", `rows touched ${legacy}`);
  }

  // Finding: an oracle-written forensic.finding.v1 in forensic's outbox is relayed and consumed by dopams.
  const loc = (db) => psql(db, `SELECT table_schema FROM information_schema.tables WHERE table_name='event_outbox' ORDER BY table_schema LIMIT 1`);
  const fsch = loc("forensic");
  check(!!fsch, `stack: forensic has an event_outbox (${fsch})`);
  if (fsch) {
    const fid = randomUUID(), cid = randomUUID(), eid = randomUUID();
    const env = { event_id: eid, event_key: `${fid}:1`, schema: "forensic.finding.v1", occurred_at: new Date().toISOString(), producer: "forensic",
      correlation_id: randomBytes(16).toString("hex"), actor: { sub: "forensic", kind: "service" }, scope: { tenant: "ap-police", nodes: ["ps:PS0412"] },
      data_classification: "synthetic", data: { finding_id: fid, case_id: cid, finding_type: "oracle_probe", severity: "high", confidence: 0.9, state: "CONFIRMED", case_number: "ORACLE-1" } };
    const v = catalogue.validatePlatformEvent("forensic.finding.v1", env);
    check(v.ok, "oracle finding envelope is catalogue-valid", v.errors);
    psql("forensic", `INSERT INTO ${fsch}.event_outbox (event_id, topic, event_key, ordering_key, envelope) VALUES ('${eid}', 'forensic.finding.v1', '${fid}:1', '${fid}', '${JSON.stringify(env).replace(/'/g, "''")}'::jsonb)`);
    const seen = await readTopic("forensic.finding.v1", (s) => s.some((m) => m.env?.event_id === eid), 120000);
    check(seen.some((m) => m.env?.event_id === eid), "stack: forensic relay published the finding to Kafka");
    let got = ""; for (let i = 0; i < 60 && !got; i++) { got = psql("dopams", `SELECT finding_id FROM forensic_finding_link WHERE finding_id::text='${fid}'`); if (!got) await sleep(2000); }
    check(got === fid, "stack: dopams consumed forensic.finding.v1 into forensic_finding_link");
  }

  // Audit: the P2/P3 sign-in journey ran just before this probe; platform audit events must be on the topic.
  const aud = await readTopic("audit.event.v1", (s) => s.some((m) => m.env?.producer === "identity-postings"), 120000);
  const prods = [...new Set(aud.map((m) => m.env?.producer).filter(Boolean))].sort();
  check(aud.length > 0 && aud.every((m) => m.env && catalogue.validatePlatformEvent("audit.event.v1", m.env).ok), `stack: every audit.event.v1 message is a catalogue-valid envelope (${aud.length})`);
  check(prods.includes("identity-postings"), `stack: audit.event.v1 from identity-postings (producers seen: ${prods.join(",")})`);
  // Relays keep up: no producer has a backlog older than 60 s.
  for (const db of ["platform", "dopams", "forensic", "social_media", "kavach", "case_fir"]) {
    const sch = loc(db);
    if (!sch) { red(`stack: ${db} has no event_outbox`); continue; }
    const stale = psql(db, `SELECT count(*) FROM ${sch}.event_outbox WHERE published_at IS NULL AND created_at < now() - interval '60 seconds'`);
    check(stale === "0", `stack: ${db} outbox has no backlog older than 60 s`, `${stale} rows`);
  }
}

const mode = process.argv[2];
const run = { chassis, fir, journey }[mode];
if (!run) { console.error("usage: _events_probe.mjs chassis|fir|journey"); process.exit(2); }
run().catch((e) => red(`probe crashed: ${e?.stack ?? e}`)).finally(() => process.exit(fail));
