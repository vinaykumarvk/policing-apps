// Enrichment consumer (LLD FR-009 §5; SM-EVENT-PROCESSING T-EV-01..08; INT-KAFKA-FIR consumer; AC-009-3/4/5; NFR-2).
// At-least-once delivery + idempotent store: the offset is committed only after the DB transaction (or the DLQ
// publish) completed; `kavach.consumed_event` (PK event_key) makes a redelivered or replayed key a no-op.
// Transaction boundary: fir_event + fir_accused_event + alert-hook writes + consumed_event — all or nothing.
import type { Consumer, EachMessagePayload, Kafka, Producer } from "kafkajs";
import type { Pool, PoolClient } from "pg";
import { FIR_TOPIC, createRetryHandler, validateFirEvent, type CctnsFirDetail, type FirEventV1 } from "@puda/api-integrations";
import type { AlertRuleHook } from "./alert-hook";
import { buildDlqRecord, sendToDlq } from "./dlq";
import { accusedFacts, buildFirEventRow } from "./enrich";
import { classify, EnrichmentError } from "./errors";

type LogFn = (message: string, fields?: Record<string, unknown>) => void;
export interface Logger {
  info: LogFn;
  warn: LogFn;
  error: LogFn;
}

export interface FirDetailSource {
  getFir(firId: number): Promise<CctnsFirDetail>;
}

export interface FirConsumerDeps {
  kafka: Kafka;
  pool: Pool;
  connector: FirDetailSource;
  /** plain producer (acks -1) for cctns.fir.v1.dlq */
  dlqProducer: Pick<Producer, "send">;
  alertHook: AlertRuleHook;
  log: Logger;
  /** KAFKA_CONSUMER_GROUP, default kavach-enrichment */
  groupId: string;
  /** default 5 */
  maxAttempts?: number;
  /** tests shorten the backoff; default createRetryHandler({ baseDelayMs: 500, maxDelayMs: 8000, jitterFactor: 0.5 }) */
  retryDelay?: (attemptIndex: number) => number;
  sessionTimeout?: number;
}

export type ProcessOutcome = "STORED" | "DUPLICATE_SKIPPED" | "DEAD_LETTERED";

const HEARTBEAT_EVERY_MS = 2000;

class AlertHookError extends Error {
  constructor(cause: unknown) {
    super(`alert hook failed: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = "AlertHookError";
  }
}

async function sleepWithHeartbeat(ms: number, heartbeat: () => Promise<void>, stopped: () => boolean): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end && !stopped()) {
    await new Promise((r) => setTimeout(r, Math.min(HEARTBEAT_EVERY_MS, Math.max(0, end - Date.now()))));
    await heartbeat().catch(() => undefined);
  }
}

/** SM-EVENT-PROCESSING for one message, without the offset commit (the caller commits after it returns). */
export function createEventProcessor(deps: Omit<FirConsumerDeps, "kafka" | "groupId">) {
  const maxAttempts = deps.maxAttempts ?? 5;
  const retry = createRetryHandler({ baseDelayMs: 500, maxDelayMs: 8000, jitterFactor: 0.5 });
  const delay = deps.retryDelay ?? ((i: number) => retry.calculateDelay(i));
  let stopped = false;

  async function stationPath(psCd: string): Promise<string> {
    const r = await deps.pool.query("SELECT node_path::text AS node_path FROM kavach.station_scope WHERE ps_cd = $1", [psCd]);
    if (!r.rowCount) throw new EnrichmentError("EVENT_ENRICHMENT_FAILED", "STATION_NOT_MAPPED", false);
    return r.rows[0].node_path as string;
  }

  async function isConsumed(key: string): Promise<boolean> {
    return ((await deps.pool.query("SELECT 1 FROM kavach.consumed_event WHERE event_key = $1", [key])).rowCount ?? 0) > 0;
  }

  /** T-EV-02 + T-EV-03. Returns STORED or DUPLICATE_SKIPPED (lost race). */
  async function enrichAndStore(event: FirEventV1, heartbeat: () => Promise<void>, attempts: number): Promise<ProcessOutcome> {
    // D-9.5: when a version at least as new as this event is already stored (an earlier event of the same FIR fetched
    // the then-current detail), this event only records its own key — no detail fetch, no second fir_event row.
    const have = await deps.pool.query("SELECT max(record_version) AS v FROM analytics.fir_event WHERE fir_id = $1", [event.fir_id]);
    if (have.rows[0]?.v !== null && have.rows[0]?.v !== undefined && Number(have.rows[0].v) >= event.record_version) {
      const ce = await deps.pool.query(
        "INSERT INTO kavach.consumed_event (event_key, topic) VALUES ($1, $2) ON CONFLICT (event_key) DO NOTHING RETURNING event_key",
        [event.event_key, FIR_TOPIC],
      );
      if (!ce.rowCount) {
        deps.log.info("METRIC", { metric: "kavach_fir_events_duplicate_total", event_key: event.event_key, race: true });
        return "DUPLICATE_SKIPPED";
      }
      const changedAt = Date.parse(event.changed_at);
      deps.log.info("METRIC", {
        metric: "kavach_fir_event_stored",
        event_key: event.event_key,
        stored_version: Number(have.rows[0].v),
        geo_precision: null,
        event_to_store_ms: Number.isNaN(changedAt) ? null : Date.now() - changedAt,
        attempts,
        covered_by_newer_version: true,
      });
      return "STORED";
    }
    const detail = await deps.connector.getFir(event.fir_id);
    await heartbeat().catch(() => undefined);
    if (detail.fir.record_version < event.record_version) {
      throw new EnrichmentError("EVENT_ENRICHMENT_FAILED", "VERSION_BEHIND", true); // replica lag (T-EV-05)
    }
    const nodePath = await stationPath(detail.fir.ps_cd);
    const row = buildFirEventRow(detail, { node_path: nodePath });
    if (row.occurrenceFallback) deps.log.warn("GEO_OCCURRENCE_FALLBACK", { fir_id: row.fir_id });
    const acc = accusedFacts(detail);

    const client: PoolClient = await deps.pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        `INSERT INTO analytics.fir_event
           (fir_id, record_version, registered_at_utc, occurred_at_utc, ps_cd, node_path, crime_head_cd, geom, geo_precision,
            fir_status_cd, final_report_at_utc, arrest_at_utc, h3_r7, h3_r8)
         VALUES ($1, $2, $3, $4, $5, $6::ltree, $7,
                 CASE WHEN $8::float8 IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($8::float8, $9::float8), 4326) END,
                 $10, $11, $12, $13::timestamptz[], $14, $15)
         ON CONFLICT (fir_id, record_version, registered_at_utc) DO NOTHING
         RETURNING fir_id`,
        // LLD FR-011 §3.2 / A-10: the five D-1 columns (F-014 facts, H3 cells) appended
        [row.fir_id, row.record_version, row.registered_at_utc, row.occurred_at_utc, row.ps_cd, row.node_path, row.crime_head_cd, row.lon, row.lat, row.geo_precision,
          row.fir_status_cd, row.final_report_at_utc, row.arrest_at_utc, row.h3_r7, row.h3_r8],
      );
      const inserted = (ins.rowCount ?? 0) > 0;
      if (inserted) {
        if (acc.persons.length > 0) {
          await client.query(
            `INSERT INTO analytics.fir_accused_event
               (fir_id, record_version, registered_at_utc, person_ref, age_yrs, gender_cd, co_accused_count,
                weapon_flag, night_flag, crime_head_cd, ps_cd, node_path)
             SELECT $1, $2, $3, p.person_ref, p.age_yrs, p.gender_cd, p.co_accused_count, $4, $5, $6, $7, $8::ltree
               FROM jsonb_to_recordset($9::jsonb) AS p(person_ref text, age_yrs smallint, gender_cd char(1), co_accused_count smallint)
             ON CONFLICT DO NOTHING`,
            [row.fir_id, row.record_version, row.registered_at_utc, acc.weaponFlag, acc.nightFlag, row.crime_head_cd, row.ps_cd, row.node_path, JSON.stringify(acc.persons)],
          );
        }
        const { occurrenceFallback: _f, ...hookRow } = row;
        try {
          await deps.alertHook.onFirEvent(client, hookRow); // a re-stored version raises no alert twice
        } catch (e) {
          throw new AlertHookError(e);
        }
      }
      const ce = await client.query(
        "INSERT INTO kavach.consumed_event (event_key, topic) VALUES ($1, $2) ON CONFLICT (event_key) DO NOTHING RETURNING event_key",
        [event.event_key, FIR_TOPIC],
      );
      if (!ce.rowCount) {
        // a concurrent duplicate (other partition) won: never store the same key twice (SM forbidden)
        await client.query("ROLLBACK");
        deps.log.info("METRIC", { metric: "kavach_fir_events_duplicate_total", event_key: event.event_key, race: true });
        return "DUPLICATE_SKIPPED";
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {
        broken = true;
      });
      throw e;
    } finally {
      client.release(broken ? true : undefined);
    }
    if (row.geo_precision === "NONE") {
      deps.log.info("GEO_UNRESOLVED", { code: "GEO_UNRESOLVED", fir_id: row.fir_id, ps_cd: row.ps_cd });
      deps.log.info("METRIC", { metric: "kavach_fir_geo_unresolved_total", fir_id: row.fir_id, ps_cd: row.ps_cd });
    }
    const changedAt = Date.parse(event.changed_at);
    deps.log.info("METRIC", {
      metric: "kavach_fir_event_stored",
      event_key: event.event_key,
      stored_version: row.record_version,
      geo_precision: row.geo_precision,
      event_to_store_ms: Number.isNaN(changedAt) ? null : Date.now() - changedAt,
      attempts,
    });
    return "STORED";
  }

  async function deadLetter(p: { partition: number; offset: string; key: string; raw: string }, code: string, message: string, attempts: number): Promise<ProcessOutcome> {
    await sendToDlq(deps.dlqProducer, buildDlqRecord({ partition: p.partition, offset: p.offset, key: p.key, rawValue: p.raw, errorCode: code, errorMessage: message, attempts }));
    deps.log.error("EVENT_ENRICHMENT_FAILED", { event_key: p.key, error_code: code, attempts });
    deps.log.info("METRIC", { metric: "kavach_fir_event_dead_lettered", event_key: p.key, error_code: code, attempts });
    return "DEAD_LETTERED";
  }

  async function process(m: { partition: number; offset: string; key: Buffer | string | null; value: Buffer | string | null }, heartbeat: () => Promise<void> = async () => undefined): Promise<ProcessOutcome> {
    const raw = m.value === null ? "" : typeof m.value === "string" ? m.value : m.value.toString("utf8");
    const key = m.key === null ? "" : typeof m.key === "string" ? m.key : m.key.toString("utf8");
    const at = { partition: m.partition, offset: m.offset, key, raw };
    // RECEIVED: parse + schema (non-retryable on failure, T-EV-07)
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return deadLetter(at, "VALIDATION_ERROR", "message value is not JSON", 1);
    }
    const v = validateFirEvent(parsed);
    if (!v.ok) return deadLetter(at, "VALIDATION_ERROR", `schema cctns.fir.v1: ${v.errors}`.slice(0, 2000), 1);
    const event = v.event;

    for (let attempt = 1; ; attempt++) {
      try {
        if (await isConsumed(event.event_key)) {
          deps.log.info("METRIC", { metric: "kavach_fir_events_duplicate_total", event_key: event.event_key }); // T-EV-01
          return "DUPLICATE_SKIPPED";
        }
        return await enrichAndStore(event, heartbeat, attempt);
      } catch (e) {
        const c = classify(e);
        if (!c.retryable || attempt >= maxAttempts || stopped) {
          if (stopped && c.retryable && attempt < maxAttempts) throw e; // shutting down: leave the offset uncommitted
          return deadLetter({ ...at, key: at.key || event.event_key }, c.code, c.message, attempt);
        }
        deps.log.warn("fir event retry", { event_key: event.event_key, attempt, error_code: c.code, reason: c.message });
        await sleepWithHeartbeat(delay(attempt - 1), heartbeat, () => stopped); // T-EV-05 → T-EV-06
      }
    }
  }

  return {
    process,
    stop() {
      stopped = true;
    },
  };
}

export function createFirConsumer(deps: FirConsumerDeps): {
  start(): Promise<void>;
  stop(): Promise<void>;
  consumer: Consumer;
  joined(): boolean;
} {
  const processor = createEventProcessor(deps);
  const consumer = deps.kafka.consumer({
    groupId: deps.groupId,
    sessionTimeout: deps.sessionTimeout ?? 30000,
    heartbeatInterval: 3000,
    retry: { retries: 8 },
  });
  let joined = false;
  consumer.on(consumer.events.GROUP_JOIN, () => {
    joined = true;
  });
  consumer.on(consumer.events.CRASH, (e) => {
    deps.log.error("kafka consumer crashed", { error: String((e.payload as { error?: Error })?.error?.message ?? "") , restart: (e.payload as { restart?: boolean })?.restart });
  });

  /**
   * from_beginning: false made durable: a group without a committed offset on a partition starts at the current end of
   * that partition. Recording that position before this process publishes anything closes the window in which a
   * first-ever (or killed-before-first-commit) consumer would skip messages produced while it was joining.
   */
  async function initGroupOffsets(): Promise<void> {
    const admin = deps.kafka.admin();
    await admin.connect();
    try {
      const committed = await admin.fetchOffsets({ groupId: deps.groupId, topics: [FIR_TOPIC] });
      const parts = committed.find((t) => t.topic === FIR_TOPIC)?.partitions ?? [];
      const missing = parts.filter((p) => p.offset === "-1" || p.offset === "");
      if (missing.length === 0) return;
      const ends = await admin.fetchTopicOffsets(FIR_TOPIC);
      const end = new Map(ends.map((e) => [e.partition, e.high]));
      try {
        await admin.setOffsets({ groupId: deps.groupId, topic: FIR_TOPIC, partitions: missing.map((p) => ({ partition: p.partition, offset: end.get(p.partition) ?? "0" })) });
      } catch {
        // the group is active (another worker): its members commit; nothing to initialise
      }
    } finally {
      await admin.disconnect().catch(() => undefined);
    }
  }

  async function eachMessage({ topic, partition, message, heartbeat }: EachMessagePayload): Promise<void> {
    await processor.process({ partition, offset: message.offset, key: message.key, value: message.value }, heartbeat);
    // T-EV-04 → COMMITTED: only after the DB commit, the duplicate skip or the DLQ publish
    await consumer.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
  }

  return {
    consumer,
    joined: () => joined,
    async start() {
      await initGroupOffsets();
      await consumer.connect();
      await consumer.subscribe({ topic: FIR_TOPIC, fromBeginning: false });
      await consumer.run({ autoCommit: false, partitionsConsumedConcurrently: 3, eachMessage });
    },
    async stop() {
      processor.stop();
      await consumer.stop().catch(() => undefined);
      await consumer.disconnect().catch(() => undefined);
    },
  };
}
