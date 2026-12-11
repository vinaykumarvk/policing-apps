// FR-009 test environment (lld/FR-009-tests.md "Helpers"; TS-FR009-INT-01/02/03). Everything runs on throwaway local
// infrastructure:
//  - kavach DB: the run's fresh `p09-kavach-api-test` container (test-global-setup.ts), worker access as kavach_worker
//    (DML-only, CAV-B05); per test file the FR-009 tables are emptied by the superuser of that container and the
//    station scope is (re)loaded with scripts/load-station-scope.ts as kavach_worker.
//  - cctns_sim: a database in the same container built the FR-002 §3.5 way (bootstrap-roles.sql as superuser,
//    migrate as cctns_sim_migrator, D-SIM-1K loaded once as the owner into a template), copied per test file;
//    the simulator REST server (apps/cctns-simulator buildServer) runs in-process on 127.0.0.1:<ephemeral> as
//    cctns_sim_api with a per-run OAuth client secret for `kavach-connector`.
//  - Kafka: the run's broker (KAFKA_BROKERS or p10-kafka-test); topics are deleted and re-created per file.
// No password, token or secret is written to disk or logged.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { Kafka, Partitioners, logLevel, type Producer } from "kafkajs";
import pg, { Pool } from "pg";
import { expect, inject } from "vitest";
import { buildEnvelope, kafkaTransport, runKafkaConsumer, type EventTransport, type PlatformEventEnvelope } from "@puda/api-core";
import { CctnsConnector, FIR_DLQ_TOPIC, FIR_TOPIC, FIR_TOPICS, createKafka, type CctnsChange } from "@puda/api-integrations";
import { CONTAINER, REPO } from "../db-env";
import { noopAlertHook, type AlertRuleHook } from "../../events/alert-hook";
import { createFirEventConsumer } from "../../events/fir-consumer";
import { initGroupOffsets } from "../../worker";
import { loadStationScope } from "../../../scripts/load-station-scope";

export const HIERARCHY_FILE = path.join(REPO, "apps/cctns-simulator/data/ap-hierarchy.json");
const SIM = path.join(REPO, "apps/cctns-simulator");
export const KAVACH_ENTRY = path.join(REPO, "apps/kavach-api/src/index.ts");

export interface LogLine {
  level: "info" | "warn" | "error";
  message: string;
  fields?: Record<string, unknown>;
}

export function requireEventsEnv(): void {
  expect(inject("DB_READY"), "DB_READY=false: the throwaway kavach test database could not be started (see [test-global-setup])").toBe(true);
  expect(inject("KAFKA_READY"), "KAFKA_READY=false: no Kafka broker (export KAFKA_BROKERS or let the setup start p10-kafka-test)").toBe(true);
}

export function capture(): { lines: LogLine[]; log: { info: (m: string, f?: Record<string, unknown>) => void; warn: (m: string, f?: Record<string, unknown>) => void; error: (m: string, f?: Record<string, unknown>) => void } } {
  const lines: LogLine[] = [];
  return {
    lines,
    log: {
      info: (message, fields) => void lines.push({ level: "info", message, fields }),
      warn: (message, fields) => void lines.push({ level: "warn", message, fields }),
      error: (message, fields) => void lines.push({ level: "error", message, fields }),
    },
  };
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs: number, label = "condition", intervalMs = 250): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}${last ? ` (last error: ${(last as Error).message})` : ""}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export async function q<T = Record<string, unknown>>(url: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: url });
  c.on("notice", () => undefined);
  await c.connect();
  try {
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.end().catch(() => undefined);
  }
}

// ───────────── cctns_sim database ─────────────

const SIM_TEMPLATE = "cs_tpl";

function docker(args: string[], input?: string): string {
  return execFileSync("docker", args, { encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
}

function kdb() {
  return inject("kavachDb");
}

function simUrls(db: string) {
  const k = kdb();
  const host = `127.0.0.1:${new URL(k.adminBase).port}/${db}`;
  return {
    db,
    admin: `${k.adminBase}/${db}`,
    migrator: `postgres://cctns_sim_migrator:${k.passwords.migrator}@${host}`,
    api: `postgres://cctns_sim_api:${k.passwords.login}@${host}`,
  };
}

async function ensureSimTemplate(): Promise<void> {
  const k = kdb();
  const has = await q(`${k.adminBase}/postgres`, "SELECT 1 FROM pg_database WHERE datname = $1", [SIM_TEMPLATE]);
  if (has.length) return;
  await q(`${k.adminBase}/postgres`, `CREATE DATABASE ${SIM_TEMPLATE}`);
  const script =
    `\\set db ${SIM_TEMPLATE}\n\\set migrator_pw '${k.passwords.migrator}'\n\\set app_pw '${k.passwords.login}'\n` +
    `\\set query_pw '${k.passwords.login}'\n\\set eval_pw '${k.passwords.login}'\n` +
    readFileSync(path.join(SIM, "scripts/bootstrap-roles.sql"), "utf8");
  docker(["exec", "-i", CONTAINER, "psql", "-U", "postgres", "-d", SIM_TEMPLATE, "-v", "ON_ERROR_STOP=1", "-q", "-X"], script);
  const { runMigrations } = await import("../../../../cctns-simulator/scripts/migrate");
  const u = simUrls(SIM_TEMPLATE);
  await runMigrations(u.migrator, () => undefined);
  const { generate } = await import("../../../../cctns-simulator/src/generator");
  const { loadRun } = await import("../../../../cctns-simulator/src/generator/load");
  const c = new pg.Client({ connectionString: u.migrator });
  c.on("notice", () => undefined);
  await c.connect();
  try {
    await loadRun(c, generate({ seed: 42, firs: 1000, profile: "train" })); // D-SIM-1K
  } finally {
    await c.end();
  }
}

export async function freshSimDb(tag: string): Promise<ReturnType<typeof simUrls>> {
  if (!/^[a-z0-9_]{1,30}$/.test(tag)) throw new Error("bad tag");
  await ensureSimTemplate();
  const k = kdb();
  const db = `cs_${tag}`;
  await q(`${k.adminBase}/postgres`, `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); // throwaway test container only
  await q(`${k.adminBase}/postgres`, `CREATE DATABASE ${db} TEMPLATE ${SIM_TEMPLATE} OWNER cctns_sim_migrator`);
  await q(`${k.adminBase}/postgres`, `REVOKE TEMPORARY ON DATABASE ${db} FROM PUBLIC`);
  return simUrls(db);
}

// ───────────── kavach database ─────────────

export function kavachUrls() {
  const k = kdb();
  return { worker: k.workerUrl, admin: `${k.adminBase}/${k.db}`, api: k.apiUrl, migrator: k.migratorUrl };
}

/** Empties the FR-009 tables (superuser, throwaway container) and loads the station scope as kavach_worker. */
export async function resetKavach(): Promise<void> {
  const u = kavachUrls();
  await q(
    u.admin,
    "TRUNCATE analytics.fir_event, analytics.fir_accused_event, kavach.consumed_event, kavach.event_consumed, kavach.station_scope",
  );
  const pool = new Pool({ connectionString: u.worker, max: 2 });
  try {
    await loadStationScope(pool, readFileSync(HIERARCHY_FILE, "utf8"));
  } finally {
    await pool.end();
  }
}

// ───────────── Kafka ─────────────

export function kafkaBrokers(): string {
  return inject("kafka").brokers;
}

export function testKafka(clientId = "kavach-test"): Kafka {
  return createKafka({ KAFKA_BROKERS: kafkaBrokers(), KAFKA_CLIENT_ID: clientId }, { log: { warn: () => undefined, error: () => undefined }, retry: { retries: 5 } });
}

/** Delete + re-create cctns.fir.v1 / .dlq (contract partition counts) on the throwaway test broker. */
export async function resetTopics(kafka: Kafka): Promise<void> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const names = FIR_TOPICS.map((t) => t.topic);
    const existing = (await admin.listTopics()).filter((t) => names.includes(t));
    if (existing.length) await admin.deleteTopics({ topics: existing, timeout: 30000 });
    await waitFor(async () => (await admin.listTopics()).every((t) => !names.includes(t)), 60_000, "topic deletion");
    await waitFor(
      async () => {
        try {
          await admin.createTopics({ waitForLeaders: true, topics: FIR_TOPICS });
        } catch (e) {
          if (!/already exists|marked for deletion/i.test(String((e as Error).message))) throw e;
        }
        const md = await admin.fetchTopicMetadata({ topics: names });
        return md.topics.every((t) => t.partitions.length === (t.name === FIR_TOPIC ? 3 : 1) && t.partitions.every((p) => p.leader >= 0));
      },
      60_000,
      "topic creation",
      1000,
    );
  } finally {
    await admin.disconnect();
  }
}

export interface TopicMessage {
  key: string;
  value: string;
  partition: number;
  offset: string;
  headers: Record<string, string>;
}

/** All messages of a topic up to the high watermark captured at call time (fresh group, never committed). */
export async function readTopic(kafka: Kafka, topic: string): Promise<TopicMessage[]> {
  const admin = kafka.admin();
  await admin.connect();
  const ends = await admin.fetchTopicOffsets(topic);
  await admin.disconnect();
  const pending = new Map(ends.filter((e) => BigInt(e.high) > BigInt(e.low)).map((e) => [e.partition, BigInt(e.high)]));
  const out: TopicMessage[] = [];
  if (pending.size === 0) return out;
  const consumer = kafka.consumer({ groupId: `kavach-test-read-${Date.now()}-${randomBytes(3).toString("hex")}` });
  await consumer.connect();
  try {
    await consumer.subscribe({ topic, fromBeginning: true });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`readTopic(${topic}) timed out`)), 60_000);
      consumer
        .run({
          autoCommit: false,
          eachMessage: async ({ partition, message }) => {
            const end = pending.get(partition);
            if (end === undefined) return;
            if (BigInt(message.offset) < end) {
              const headers: Record<string, string> = {};
              for (const [k, v] of Object.entries(message.headers ?? {})) headers[k] = String(v);
              out.push({ key: message.key?.toString() ?? "", value: message.value?.toString() ?? "", partition, offset: message.offset, headers });
            }
            if (BigInt(message.offset) + 1n >= end) {
              pending.delete(partition);
              if (pending.size === 0) {
                clearTimeout(timer);
                resolve();
              }
            }
          },
        })
        .catch(reject);
    });
  } finally {
    await consumer.disconnect().catch(() => undefined);
  }
  return out;
}

export async function readTopicKeys(kafka: Kafka, topic = FIR_TOPIC): Promise<string[]> {
  return (await readTopic(kafka, topic)).map((m) => m.key);
}

export async function plainProducer(kafka: Kafka): Promise<Producer> {
  const p = kafka.producer({ createPartitioner: Partitioners.DefaultPartitioner });
  await p.connect();
  return p;
}

/** Container hosting the run's broker (pause/unpause for TC-009-41). */
export function kafkaContainer(): string | null {
  return inject("kafka").container;
}

// ───────────── simulator ─────────────

export interface SimHandle {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  close(): Promise<void>;
}

export async function startSim(apiUrl: string, opts: { rateLimitMax?: number; env?: Record<string, string> } = {}): Promise<SimHandle> {
  const { buildServer } = await import("../../../../cctns-simulator/src/server");
  const { hashSecret } = await import("../../../../cctns-simulator/src/oauth/client-store");
  const { parseFaultConfig } = await import("../../../../cctns-simulator/src/faults");
  const clientSecret = `${randomBytes(24).toString("hex")}`; // per-run, ≥ 32 chars
  const app = await buildServer({
    config: {
      databaseUrl: apiUrl,
      tokenSecret: randomBytes(32).toString("hex"),
      tokenTtlSeconds: 900,
      clients: [{ client_id: "kavach-connector", client_secret_hash: await hashSecret(clientSecret), scopes: ["cctns.fir.read", "cctns.person.read", "cctns.changes.read"] }],
      faults: parseFaultConfig(opts.env ?? {}),
      port: 0,
      shutdownTimeoutMs: 1000,
    },
    logger: false,
    activeCacheTtlMs: 0,
    rateLimitMax: opts.rateLimitMax ?? 1_000_000,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as net.AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}/cctns/v1`, clientId: "kavach-connector", clientSecret, close: () => app.close() };
}

export type ProxyRule = (req: { method: string; path: string }) => { status: number; body: unknown; headers?: Record<string, string> } | null | "transform-stale";

/** Test-only HTTP proxy in front of the simulator ("a test-only fake HTTP server on CCTNS_SIM_BASE_URL"). */
export async function startFaultProxy(targetBaseUrl: string): Promise<{ baseUrl: string; setRule(r: ProxyRule | null): void; hits: Array<{ path: string; status: number }>; close(): Promise<void> }> {
  const target = new URL(targetBaseUrl);
  let rule: ProxyRule | null = null;
  const hits: Array<{ path: string; status: number }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const p = (req.url ?? "/").replace(/^\/cctns\/v1/, "");
    const r = rule ? rule({ method: req.method ?? "GET", path: p }) : null;
    if (r && r !== "transform-stale") {
      hits.push({ path: p, status: r.status });
      res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) });
      res.end(JSON.stringify(r.body));
      return;
    }
    const upstream = await fetch(`${target.origin}${req.url}`, {
      method: req.method,
      headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !["host", "content-length", "connection"].includes(k)).map(([k, v]) => [k, String(v)])),
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    let body = Buffer.from(await upstream.arrayBuffer());
    if (r === "transform-stale" && upstream.status === 200) {
      const j = JSON.parse(body.toString("utf8"));
      if (j?.fir) j.fir.record_version = 0; // replica lag: older than any event (VERSION_BEHIND)
      body = Buffer.from(JSON.stringify(j));
    }
    hits.push({ path: p, status: upstream.status });
    const headers: Record<string, string> = { "content-type": upstream.headers.get("content-type") ?? "application/json" };
    const ra = upstream.headers.get("retry-after");
    if (ra) headers["retry-after"] = ra;
    res.writeHead(upstream.status, headers);
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/cctns/v1`,
    setRule: (r) => {
      rule = r;
    },
    hits,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

// ───────────── simulator writes (cctns_writer = cctns_sim_api) ─────────────

export interface Station {
  ps_cd: string;
  ps_lat: number | null;
  ps_long: number | null;
  dist_cd: string;
}

export async function pickStation(simApiUrl: string, withCoords = true, offset = 0): Promise<Station> {
  const rows = await q<Station>(
    simApiUrl,
    `SELECT ps_cd, ps_lat::float8 AS ps_lat, ps_long::float8 AS ps_long, dist_cd FROM cctns.m_police_station
      WHERE ${withCoords ? "ps_lat IS NOT NULL AND ps_long IS NOT NULL" : "ps_lat IS NULL"} ORDER BY ps_cd OFFSET $1 LIMIT 1`,
    [offset],
  );
  if (!rows.length) throw new Error("no station");
  return rows[0];
}

export interface InsertFirOpts {
  station?: Station;
  geoPrec?: "O" | "S" | "N";
  occ?: { lat: number; lon: number } | null;
  /** IST local text 'YYYY-MM-DD HH:MM:SS'; default now in IST */
  regDtIst?: string;
  occFromIst?: string | null;
  crimeHeadCd?: string;
  accused?: Array<{ gender: "M" | "F" | "T" | "U"; age: number | null }>;
  weapon?: string | null;
  /** false (default): children are written with cctns.bulk_load=on so the insert is ONE outbox row (one version) */
  bumpChildren?: boolean;
  withCrimeDetails?: boolean;
}

let serial = 0;
function istNowText(): string {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");
}

async function crimeHead(c: pg.ClientBase): Promise<string> {
  const r = await c.query("SELECT crime_head_cd FROM cctns.m_crime_head WHERE parent_cd IS NOT NULL ORDER BY crime_head_cd LIMIT 1");
  return r.rows[0].crime_head_cd as string;
}

/** Inserts one FIR in its own transaction. Returns ids and the committed record_version. */
export async function simInsertFir(simApiUrl: string, o: InsertFirOpts = {}, client?: pg.ClientBase): Promise<{ firId: number; regNum: string; version: number; psCd: string }> {
  const own = !client;
  const c = client ?? new pg.Client({ connectionString: simApiUrl });
  if (own) await (c as pg.Client).connect();
  try {
    if (own) await c.query("BEGIN");
    const st = o.station ?? (await pickStation(simApiUrl));
    const firId = Number((await c.query("SELECT nextval('cctns.t_fir_registration_fir_id_seq') AS id")).rows[0].id);
    serial = (serial + 1) % 10000;
    const regNum = `${st.ps_cd}/2026/T${String(firId % 1_000_000).padStart(6, "0")}`;
    const prec = o.geoPrec ?? (o.occ ? "O" : "S");
    await c.query(
      `INSERT INTO cctns.t_fir_registration (fir_id, fir_reg_num, ps_cd, fir_reg_dt, info_receipt_dt, occ_from_dt, occ_lat, occ_long, occ_geo_prec_cd, brief_facts, fir_status_cd)
       VALUES ($1, $2, $3, $4::timestamp, $4::timestamp, $5::timestamp, $6, $7, $8, 'synthetic test FIR', 'UI')`,
      [firId, regNum, st.ps_cd, o.regDtIst ?? istNowText(), o.occFromIst ?? null, o.occ?.lat ?? null, o.occ?.lon ?? null, prec],
    );
    if (!o.bumpChildren) await c.query("SELECT set_config('cctns.bulk_load', 'on', true)");
    if (o.withCrimeDetails !== false) {
      await c.query("INSERT INTO cctns.t_crime_details (fir_id, crime_head_cd, modus_operandi, weapon_used) VALUES ($1, $2, 'test', $3)", [firId, o.crimeHeadCd ?? (await crimeHead(c)), o.weapon ?? null]);
    }
    for (const a of o.accused ?? []) {
      const p = await c.query("INSERT INTO cctns.t_person (name_en, name_te, gender_cd, age_yrs, dist_cd) VALUES ('Test Accused', 'పరీక్ష', $1, $2, $3) RETURNING person_id", [a.gender, a.age, st.dist_cd]);
      await c.query("INSERT INTO cctns.t_fir_person (fir_id, person_id, role_cd) VALUES ($1, $2, 'ACC')", [firId, p.rows[0].person_id]);
    }
    if (!o.bumpChildren) await c.query("SELECT set_config('cctns.bulk_load', 'off', true)");
    const v = await c.query("SELECT record_version FROM cctns.t_fir_registration WHERE fir_id = $1", [firId]);
    if (own) await c.query("COMMIT");
    return { firId, regNum, version: Number(v.rows[0].record_version), psCd: st.ps_cd };
  } catch (e) {
    if (own) await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    if (own) await (c as pg.Client).end().catch(() => undefined);
  }
}

/** One UPDATE of the FIR row (record_version + 1, one outbox row). */
export async function simUpdateFir(simApiUrl: string, firId: number): Promise<number> {
  const r = await q<{ record_version: number }>(simApiUrl, "UPDATE cctns.t_fir_registration SET fir_status_cd = 'CS' WHERE fir_id = $1 RETURNING record_version", [firId]);
  return Number(r[0].record_version);
}

/** A client with an open transaction (late-commit / rollback cases). */
export async function simOpenTxn(simApiUrl: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: simApiUrl });
  await c.connect();
  await c.query("BEGIN");
  return c;
}

export async function maxChangeSeq(simApiUrl: string): Promise<bigint> {
  const r = await q<{ m: string }>(simApiUrl, "SELECT COALESCE(max(change_seq), 0)::text AS m FROM cctns_outbox.fir_change");
  return BigInt(r[0].m);
}

// ───────────── test upstream: what case-fir publishes (ADR-006 D-P4-2) ─────────────
// kavach no longer polls CCTNS; case-fir (apps/case-fir-api, its own suite) is the producer of cctns.fir.v1. These
// suites stand in for it with a minimal in-process upstream that reads the simulator's change feed and publishes the
// same platform envelope (producer case-fir, event_key <fir_id>:<record_version>, Kafka key fir_id) straight to Kafka.

/** The cctns.fir.v1 envelope case-fir publishes for one change (catalogue-validated by buildEnvelope). */
export function firEnvelopeOf(change: Pick<CctnsChange, "fir_id" | "record_version" | "ps_cd" | "changed_at"> & Partial<CctnsChange>): PlatformEventEnvelope {
  return buildEnvelope({
    topic: FIR_TOPIC,
    producer: "case-fir",
    eventKey: `${change.fir_id}:${change.record_version}`,
    data: {
      fir_id: change.fir_id,
      record_version: change.record_version,
      change_seq: change.change_seq ?? 1,
      change_type: change.change_type ?? (change.record_version > 1 ? "UPDATE" : "INSERT"),
      fir_reg_num: change.fir_reg_num ?? null,
      ps_cd: change.ps_cd,
      changed_at: change.changed_at,
      source: { connector: "cctns", mode: "simulator" },
    },
    actor: { sub: "case-fir", kind: "service" },
    scope: { tenant: "ap-police", nodes: [`ps:${change.ps_cd}`] },
    correlationId: randomBytes(16).toString("hex"),
    dataClassification: "synthetic",
    occurredAt: change.changed_at,
  });
}

/** Kafka message of an envelope as case-fir's relay sends it (key = ordering key = fir_id). */
export function firMessage(env: PlatformEventEnvelope, partition?: number): { key: string; value: string; partition?: number } {
  const key = String((env.data as { fir_id: number }).fir_id);
  return { key, value: JSON.stringify(env), ...(partition !== undefined ? { partition } : {}) };
}

export interface Upstream {
  /** event_keys published so far */
  published: string[];
  stop(): Promise<void>;
}

/** Polls the simulator feed from `fromSeq` every `intervalMs` and publishes each change once (in-memory cursor). */
export async function startUpstream(o: { sim: { baseUrl: string; clientId: string; clientSecret: string }; fromSeq: bigint; intervalMs?: number }): Promise<Upstream> {
  const connector = new CctnsConnector({ baseUrl: o.sim.baseUrl, clientId: o.sim.clientId, clientSecret: o.sim.clientSecret, mode: "simulator" });
  const transport: EventTransport = kafkaTransport({ brokers: kafkaBrokers().split(","), clientId: `kavach-test-upstream-${randomBytes(2).toString("hex")}`, retry: { retries: 2 } });
  let cursor = o.fromSeq;
  let stopped = false;
  const published: string[] = [];
  const loop = (async () => {
    while (!stopped) {
      try {
        const page = await connector.listChanges(cursor, 200);
        const envs = page.items.map((c) => firEnvelopeOf(c));
        if (envs.length) {
          await transport.publish(
            FIR_TOPIC,
            envs.map((e) => {
              const key = String((e.data as { fir_id: number }).fir_id);
              return { key, orderingKey: key, value: Buffer.from(JSON.stringify(e)), headers: { schema: FIR_TOPIC, producer: "case-fir", event_id: e.event_id } };
            }),
          );
          published.push(...envs.map((e) => e.event_key));
        }
        cursor = BigInt(page.next_after);
        if (page.has_more) continue;
      } catch {
        // broker or feed unavailable: the same page is retried next tick (nothing skipped)
      }
      await new Promise((r) => setTimeout(r, o.intervalMs ?? 500));
    }
  })();
  return {
    published,
    async stop() {
      stopped = true;
      await loop;
      await transport.close().catch(() => undefined);
    },
  };
}

// ───────────── in-process pipeline (upstream + the envelope consumer as kavach_worker) ─────────────

export interface Pipeline {
  upstream: Upstream | null;
  logs: LogLine[];
  pool: Pool;
  connector: CctnsConnector;
  stop(): Promise<void>;
}

export async function startPipeline(o: {
  kafka: Kafka;
  sim: { baseUrl: string; clientId: string; clientSecret: string };
  /** simulator database (the upstream starts at its current max change_seq) */
  simApiUrl: string;
  groupId: string;
  intervalMs?: number;
  alertHook?: AlertRuleHook;
  consumer?: boolean;
  upstream?: boolean;
  retryDelay?: (i: number) => number;
}): Promise<Pipeline> {
  const cap = capture();
  const pool = new Pool({ connectionString: kavachUrls().worker, max: 8 });
  const connector = new CctnsConnector({ baseUrl: o.sim.baseUrl, clientId: o.sim.clientId, clientSecret: o.sim.clientSecret, mode: "simulator" });
  const brokers = kafkaBrokers().split(",");
  const dlq = kafkaTransport({ brokers, clientId: "kavach-test-dlq" });
  let runner: { stop(): Promise<void> } | null = null;
  if (o.consumer !== false) {
    const consumer = createFirEventConsumer({ pool, connector, dlq, alertHook: o.alertHook ?? noopAlertHook, log: cap.log, ...(o.retryDelay ? { retryDelay: o.retryDelay } : {}) });
    await initGroupOffsets(o.kafka, o.groupId);
    runner = await runKafkaConsumer(consumer, { brokers, groupId: o.groupId, topics: [FIR_TOPIC], clientId: `kavach-test-${o.groupId}`, fromBeginning: false, logger: cap.log });
  }
  // the upstream (case-fir stand-in) starts at the feed's current end, so each suite sees only its own changes
  const upstream = o.upstream === false ? null : await startUpstream({ sim: o.sim, fromSeq: await maxChangeSeq(o.simApiUrl), intervalMs: o.intervalMs ?? 500 });
  return {
    upstream,
    logs: cap.lines,
    pool,
    connector,
    async stop() {
      await upstream?.stop().catch(() => undefined);
      await runner?.stop().catch(() => undefined);
      await dlq.close().catch(() => undefined);
      await pool.end().catch(() => undefined);
    },
  };
}

// ───────────── worker child process (real entry point, SIGKILL-able) ─────────────

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

export interface WorkerProcess {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<number | null>;
  port: number;
}

export async function startWorkerProcess(env: Record<string, string>, entry: string = KAVACH_ENTRY): Promise<WorkerProcess> {
  const port = env.PORT ? Number(env.PORT) : await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", entry], {
    cwd: path.join(REPO, "apps/kavach-api"),
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_ENV: "test", DATABASE_SSL: "false", KAVACH_MODE: "worker", PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout?.on("data", (d) => {
    out += String(d);
    if (out.length > 4_000_000) out = out.slice(-2_000_000);
  });
  child.stderr?.on("data", (d) => {
    err += String(d);
    if (err.length > 4_000_000) err = err.slice(-2_000_000);
  });
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  return { child, out: () => out, err: () => err, exited, port };
}

export function workerEnv(sim: { baseUrl: string; clientId: string; clientSecret: string }, groupId: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    KAVACH_WORKER_DATABASE_URL: kavachUrls().worker,
    KAFKA_BROKERS: kafkaBrokers(),
    KAFKA_CONSUMER_GROUP: groupId,
    CONNECTOR_MODE_CCTNS: "simulator",
    CCTNS_SIM_BASE_URL: sim.baseUrl,
    CCTNS_SIM_CLIENT_ID: sim.clientId,
    CCTNS_SIM_CLIENT_SECRET: sim.clientSecret,
    ...extra,
  };
}

// ───────────── SQL invariants (lld/FR-009-tests.md, must hold after every integration test) ─────────────

// Invariants 5 and 7 (connector cursor / connector dead letters) moved to case-fir with the poller (ADR-006 D-P4-2;
// apps/case-fir-api/src/__tests__/cctns-simulator.int.test.ts). Consumed keys live in kavach.event_consumed.
export async function assertInvariants(_simApiUrl: string): Promise<void> {
  const u = kavachUrls().admin;
  const one = async (sql: string, params: unknown[] = []) => Number((await q<{ n: string }>(u, sql, params))[0].n);
  expect(await one(`SELECT count(*) AS n FROM analytics.fir_event e WHERE NOT EXISTS (SELECT 1 FROM kavach.event_consumed c WHERE c.consumer = 'kavach-fir' AND split_part(c.event_key, ':', 1)::bigint = e.fir_id)`), "invariant 1").toBe(0);
  expect(await one(`SELECT count(*) AS n FROM analytics.fir_event WHERE (geo_precision = 'NONE') <> (geom IS NULL)`), "invariant 2").toBe(0);
  expect(await one(`SELECT count(*) AS n FROM analytics.fir_event e LEFT JOIN kavach.station_scope s ON s.ps_cd = e.ps_cd WHERE s.ps_cd IS NULL OR s.node_path <> e.node_path`), "invariant 3").toBe(0);
  expect(await one(`SELECT count(*) AS n FROM analytics.fir_event WHERE geom IS NOT NULL AND NOT (ST_Y(geom) BETWEEN 12.5 AND 19.5 AND ST_X(geom) BETWEEN 76.5 AND 85.0)`), "invariant 4").toBe(0);
  expect(await one(`SELECT count(*) AS n FROM kavach.event_consumed WHERE event_key !~ '^[0-9]+:[0-9]+$' OR topic <> 'cctns.fir.v1' OR consumer <> 'kavach-fir'`), "invariant 6").toBe(0);
  expect(await one(`SELECT count(*) AS n FROM kavach.station_scope WHERE NOT (node_path <@ district_path)`), "invariant 8").toBe(0);
}

export { FIR_TOPIC, FIR_DLQ_TOPIC, logLevel };
