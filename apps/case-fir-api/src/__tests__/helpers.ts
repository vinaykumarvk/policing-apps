// case-fir test environment: the migrated case_fir database (CCTNS_DATABASE_URL), a real Kafka broker (KAFKA_BROKERS),
// a programmable fake CCTNS change feed (the external API contract the connector speaks: oauth/token + /changes, as
// apps/cctns-simulator) and small Kafka / SQL helpers. Nothing here writes a secret to disk or logs one.
import { randomBytes } from "node:crypto";
import http from "node:http";
import type net from "node:net";
import { Kafka, logLevel } from "kafkajs";
import pg from "pg";
import { expect } from "vitest";
import type { CctnsChange } from "@puda/api-integrations";

export function testEnv(): { url: string; brokers: string[] } {
  const url = process.env.CCTNS_DATABASE_URL;
  const brokers = process.env.KAFKA_BROKERS;
  expect(url, "CCTNS_DATABASE_URL is not set: run the suite through docs/spec/pipeline-adr006-p4/checks/testdb.sh case-fir").toBeTruthy();
  expect(brokers, "KAFKA_BROKERS is not set: run the suite through docs/spec/pipeline-adr006-p4/checks/testdb.sh case-fir").toBeTruthy();
  return { url: url as string, brokers: (brokers as string).split(",").map((b) => b.trim()).filter(Boolean) };
}

export function newPool(max = 6): pg.Pool {
  const p = new pg.Pool({ connectionString: testEnv().url, max });
  p.on("error", () => undefined);
  return p;
}

/** Empties the case-fir tables (throwaway test database). */
export async function resetCaseFir(pool: pg.Pool): Promise<void> {
  await pool.query("TRUNCATE case_fir.connector_cursor, case_fir.connector_dead_letter, case_fir.event_outbox, case_fir.event_consumed, case_fir.audit_event");
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs: number, label = "condition", intervalMs = 200): Promise<T> {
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

export interface LogLine {
  level: "info" | "warn" | "error";
  message: string;
  fields?: Record<string, unknown>;
}

export function capture() {
  const lines: LogLine[] = [];
  return {
    lines,
    log: {
      info: (message: string, fields?: Record<string, unknown>) => void lines.push({ level: "info", message, fields }),
      warn: (message: string, fields?: Record<string, unknown>) => void lines.push({ level: "warn", message, fields }),
      error: (message: string, fields?: Record<string, unknown>) => void lines.push({ level: "error", message, fields }),
    },
  };
}

/** A FIR id range of this test run, far from the simulator's and the oracle stub's ids. */
export function firBase(): number {
  return 900_000_000 + Math.floor(Math.random() * 90_000_000);
}

// ───────────── fake CCTNS change feed ─────────────

export type FeedRule = (req: { method: string; path: string }) => { status: number; body: unknown; headers?: Record<string, string> } | null;

export interface FakeFeed {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  /** appends changes; change_seq is assigned in order when omitted */
  push(...changes: Array<Partial<CctnsChange> & { fir_id: number }>): CctnsChange[];
  setRule(r: FeedRule | null): void;
  hits: Array<{ path: string; status: number }>;
  /** D-P5-2: persons served by GET /firs/{firId}; mobile_no / uid_no only for a token with cctns.person.identifiers.read */
  setPersons(firId: number, persons: FeedPerson[]): void;
  /** scope parameter of every token request, in order */
  tokenScopes: string[];
  close(): Promise<void>;
}

export interface FeedPerson {
  person_id: number;
  name_en: string;
  age_yrs: number | null;
  gender_cd: string;
  role_cd: "ACC" | "VIC" | "COMP" | "WIT";
  mobile_no: string | null;
  uid_no: string | null;
}

export async function startFakeFeed(): Promise<FakeFeed> {
  const feed: CctnsChange[] = [];
  let rule: FeedRule | null = null;
  let seq = 0;
  const hits: Array<{ path: string; status: number }> = [];
  const persons = new Map<number, FeedPerson[]>();
  const tokenScopes: string[] = [];
  const tokens = new Map<string, string[]>();
  const clientSecret = randomBytes(24).toString("hex");
  const send = (res: http.ServerResponse, p: string, status: number, body: unknown, headers: Record<string, string> = {}) => {
    hits.push({ path: p, status });
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const p = u.pathname.replace(/^\/cctns\/v1/, "");
    const r = rule ? rule({ method: req.method ?? "GET", path: p }) : null;
    if (r) return send(res, p, r.status, r.body, r.headers);
    if (req.method === "POST" && p === "/oauth/token") {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (!/^Basic /.test(req.headers.authorization ?? "")) return send(res, p, 401, { error: "invalid_client" });
      const asked = (new URLSearchParams(body).get("scope") ?? "").trim();
      tokenScopes.push(asked);
      const scopes = asked ? asked.split(/\s+/) : ["cctns.fir.read", "cctns.person.read", "cctns.changes.read"];
      const token = `t-${randomBytes(8).toString("hex")}`;
      tokens.set(token, scopes);
      return send(res, p, 200, { access_token: token, token_type: "Bearer", expires_in: 3600, scope: scopes.join(" ") });
    }
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    const scopes = bearer ? tokens.get(bearer) : undefined;
    if (!scopes) return send(res, p, 401, { error: { code: "UNAUTHORIZED" } });
    const fm = /^\/firs\/(\d+)$/.exec(p);
    if (req.method === "GET" && fm) {
      const id = Number(fm[1]);
      const last = [...feed].reverse().find((c) => c.fir_id === id);
      if (!last) return send(res, p, 404, { error: "CCTNS_NOT_FOUND" });
      const full = scopes.includes("cctns.person.identifiers.read");
      return send(res, p, 200, {
        fir: { fir_id: id, fir_reg_num: last.fir_reg_num, ps_cd: last.ps_cd, fir_reg_dt: last.changed_at, occ_from_dt: null, occ_lat: null, occ_long: null, occ_geo_prec_cd: "N", record_version: last.record_version },
        station: { ps_cd: last.ps_cd, ps_lat: null, ps_long: null },
        crime_details: null,
        persons: (persons.get(id) ?? []).map(({ mobile_no, uid_no, ...rest }) => ({
          ...rest,
          uid_no_masked: uid_no ? uid_no.slice(-4) : null,
          mobile_no_masked: mobile_no ? mobile_no.slice(-4) : null,
          ...(full ? { mobile_no, uid_no } : {}),
        })),
      });
    }
    if (req.method === "GET" && p === "/changes") {
      const after = Number(u.searchParams.get("after") ?? "0");
      const limit = Number(u.searchParams.get("limit") ?? "500");
      const rest = feed.filter((c) => c.change_seq > after).sort((a, b) => a.change_seq - b.change_seq);
      const items = rest.slice(0, limit);
      return send(res, p, 200, { items, next_after: items.length ? items[items.length - 1].change_seq : after, has_more: rest.length > limit, watermark: seq });
    }
    return send(res, p, 404, { error: { code: "NOT_FOUND" } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/cctns/v1`,
    clientId: "case-fir-connector",
    clientSecret,
    push(...changes) {
      const out: CctnsChange[] = [];
      for (const c of changes) {
        seq = c.change_seq ?? seq + 1;
        const full: CctnsChange = {
          change_seq: seq,
          fir_id: c.fir_id,
          ps_cd: c.ps_cd ?? "PS0412",
          fir_reg_num: c.fir_reg_num ?? `PS0412/2026/${String(c.fir_id).slice(-5)}`,
          record_version: c.record_version ?? 1,
          change_type: c.change_type ?? ((c.record_version ?? 1) === 1 ? "INSERT" : "UPDATE"),
          changed_at: c.changed_at ?? new Date().toISOString(),
        };
        feed.push(full);
        out.push(full);
      }
      return out;
    },
    setRule: (r) => {
      rule = r;
    },
    hits,
    setPersons: (firId, list) => void persons.set(firId, list),
    tokenScopes,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

// ───────────── Kafka ─────────────

export function testKafka(): Kafka {
  return new Kafka({ clientId: `case-fir-test-${process.pid}`, brokers: testEnv().brokers, logLevel: logLevel.NOTHING, retry: { retries: 5 } });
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
  let ends: Array<{ partition: number; high: string; low: string }>;
  try {
    ends = await admin.fetchTopicOffsets(topic);
  } finally {
    await admin.disconnect();
  }
  const pending = new Map(ends.filter((e) => BigInt(e.high) > BigInt(e.low)).map((e) => [e.partition, BigInt(e.high)]));
  const out: TopicMessage[] = [];
  if (pending.size === 0) return out;
  const consumer = kafka.consumer({ groupId: `case-fir-test-read-${Date.now()}-${randomBytes(3).toString("hex")}` });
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

/** event_keys of cctns.fir.v1 envelopes on the topic for the given FIR (by data.fir_id). */
export async function topicKeysFor(kafka: Kafka, firId: number): Promise<string[]> {
  const msgs = await readTopic(kafka, "cctns.fir.v1").catch(() => [] as TopicMessage[]);
  return msgs
    .map((m) => {
      try {
        return JSON.parse(m.value) as { event_key?: string; data?: { fir_id?: number } };
      } catch {
        return null;
      }
    })
    .filter((e): e is { event_key: string; data: { fir_id: number } } => !!e && e.data?.fir_id === firId && typeof e.event_key === "string")
    .map((e) => e.event_key);
}

export async function outboxKeysFor(pool: pg.Pool, firId: number): Promise<string[]> {
  const r = await pool.query<{ event_key: string }>(
    "SELECT event_key FROM case_fir.event_outbox WHERE topic = 'cctns.fir.v1' AND ordering_key = $1 ORDER BY id",
    [String(firId)],
  );
  return r.rows.map((x) => x.event_key);
}

export async function cursorOf(pool: pg.Pool): Promise<bigint> {
  const r = await pool.query<{ cursor_value: string }>("SELECT cursor_value FROM case_fir.connector_cursor WHERE connector = 'cctns'");
  return r.rowCount ? BigInt(r.rows[0].cursor_value) : -1n;
}
