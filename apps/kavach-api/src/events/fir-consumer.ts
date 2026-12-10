// Enrichment consumer (LLD FR-009 §5; SM-EVENT-PROCESSING T-EV-01..08; AC-009-3/4/5; NFR-2) on the ADR-006 platform
// envelope (D-P4-2): cctns.fir.v1 is produced by case-fir (outbox → Kafka / Pub/Sub) and consumed here through the
// api-core consumer base (createEventConsumer, consumer "kavach-fir"). At-least-once delivery + idempotent store: the
// base records (consumer, topic, event_key) in kavach.event_consumed in the SAME transaction as the handler's writes
// (fir_event + fir_accused_event + alert-hook writes), so a redelivered or replayed key is a no-op; the Kafka offset /
// Pub/Sub ack follows only after that transaction (or the DLQ publish) completed. Migration 017 copied the keys of the
// legacy kavach.consumed_event into kavach.event_consumed, so nothing stored before the switch is applied twice.
// The handler reads data.* of the envelope and still fetches the FIR detail from the CCTNS API (an external read).
import type { PoolClient } from "pg";
import {
  createEventConsumer,
  type ConsumeOutcome,
  type EventConsumer,
  type EventLogger,
  type EventTransport,
  type PlatformEventEnvelope,
} from "@puda/api-core";
import { createRetryHandler, type CctnsFirDetail } from "@puda/api-integrations";
import type { AlertRuleHook } from "./alert-hook";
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

/** The consumer name of the idempotency key (kavach.event_consumed.consumer). */
export const FIR_CONSUMER = "kavach-fir";
export const FIR_EVENT_TOPIC = "cctns.fir.v1";
/** Pub/Sub push route of the api mode (EVENT_TRANSPORT=pubsub); public for user tokens, OIDC-verified (R-P4-5). */
export const FIR_PUSH_PATH = "/internal/pubsub/cctns.fir.v1";

export interface FirConsumerDeps {
  pool: { connect(): Promise<PoolClient> };
  connector: FirDetailSource;
  /** where cctns.fir.v1.dlq messages are published */
  dlq: EventTransport;
  alertHook: AlertRuleHook;
  log: Logger;
  /** default 5 */
  maxAttempts?: number;
  /** delay before retry n (0-based index); default createRetryHandler({ baseDelayMs: 500, maxDelayMs: 8000, jitterFactor: 0.5 }) */
  retryDelay?: (attemptIndex: number) => number;
}

export type ProcessOutcome = "STORED" | "DUPLICATE_SKIPPED" | "DEAD_LETTERED";

interface FirData {
  fir_id: number;
  record_version: number;
  changed_at: string;
}

class AlertHookError extends Error {
  constructor(cause: unknown) {
    super(`alert hook failed: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = "AlertHookError";
  }
}

/** A handler failure as the consumer base sees it: "<taxonomy code>: <reason>" (the DLQ `error` header), retryable flag. */
class FirHandlerError extends Error {
  constructor(
    readonly code: string,
    readonly reason: string,
    readonly retryable: boolean,
  ) {
    super(`${code}: ${reason}`);
    this.name = "FirHandlerError";
  }
}

/**
 * The envelope consumer for cctns.fir.v1 (Kafka runner in the worker, Pub/Sub push route in the api mode). Log event
 * names and metrics are those of the legacy consumer: kavach_fir_event_stored, kavach_fir_events_duplicate_total,
 * GEO_UNRESOLVED, "fir event retry", EVENT_ENRICHMENT_FAILED, kavach_fir_event_dead_lettered.
 */
export function createFirEventConsumer(deps: FirConsumerDeps): EventConsumer & { process(input: Buffer | string | object): Promise<ProcessOutcome> } {
  const retry = createRetryHandler({ baseDelayMs: 500, maxDelayMs: 8000, jitterFactor: 0.5 });
  const delay = deps.retryDelay ?? ((i: number) => retry.calculateDelay(i));
  /** attempts and last failure per event_key while a message is in flight */
  const inFlight = new Map<string, { attempts: number; code?: string }>();

  async function stationPath(client: PoolClient, psCd: string): Promise<string> {
    const r = await client.query("SELECT node_path::text AS node_path FROM kavach.station_scope WHERE ps_cd = $1", [psCd]);
    if (!r.rowCount) throw new EnrichmentError("EVENT_ENRICHMENT_FAILED", "STATION_NOT_MAPPED", false);
    return r.rows[0].node_path as string;
  }

  /** T-EV-02 + T-EV-03 on the consumer base's transaction (the event is already marked consumed in it). */
  async function enrichAndStore(env: PlatformEventEnvelope, client: PoolClient, attempts: number): Promise<void> {
    const event = env.data as unknown as FirData;
    // D-9.5: when a version at least as new as this event is already stored (an earlier event of the same FIR fetched
    // the then-current detail), this event only records its own key — no detail fetch, no second fir_event row.
    const have = await client.query("SELECT max(record_version) AS v FROM analytics.fir_event WHERE fir_id = $1", [event.fir_id]);
    if (have.rows[0]?.v !== null && have.rows[0]?.v !== undefined && Number(have.rows[0].v) >= event.record_version) {
      const changedAt = Date.parse(event.changed_at);
      deps.log.info("METRIC", {
        metric: "kavach_fir_event_stored",
        event_key: env.event_key,
        stored_version: Number(have.rows[0].v),
        geo_precision: null,
        event_to_store_ms: Number.isNaN(changedAt) ? null : Date.now() - changedAt,
        attempts,
        covered_by_newer_version: true,
      });
      return;
    }
    const detail = await deps.connector.getFir(event.fir_id);
    if (detail.fir.record_version < event.record_version) {
      throw new EnrichmentError("EVENT_ENRICHMENT_FAILED", "VERSION_BEHIND", true); // replica lag (T-EV-05)
    }
    const nodePath = await stationPath(client, detail.fir.ps_cd);
    const row = buildFirEventRow(detail, { node_path: nodePath });
    if (row.occurrenceFallback) deps.log.warn("GEO_OCCURRENCE_FALLBACK", { fir_id: row.fir_id });
    const acc = accusedFacts(detail);

    const ins = await client.query(
      `INSERT INTO analytics.fir_event
         (fir_id, record_version, registered_at_utc, occurred_at_utc, ps_cd, node_path, crime_head_cd, geom, geo_precision,
          fir_status_cd, final_report_at_utc, arrest_at_utc, h3_r7, h3_r8)
       VALUES ($1, $2, $3, $4, $5, $6::ltree, $7,
               CASE WHEN $8::float8 IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($8::float8, $9::float8), 4326) END,
               $10, $11, $12, $13::timestamptz[], $14, $15)
       ON CONFLICT (fir_id, record_version) DO NOTHING
       RETURNING fir_id`,
      // LLD FR-011 §3.2 / A-10: the five D-1 columns (F-014 facts, H3 cells) appended
      [row.fir_id, row.record_version, row.registered_at_utc, row.occurred_at_utc, row.ps_cd, row.node_path, row.crime_head_cd, row.lon, row.lat, row.geo_precision,
        row.fir_status_cd, row.final_report_at_utc, row.arrest_at_utc, row.h3_r7, row.h3_r8],
    );
    if ((ins.rowCount ?? 0) > 0) {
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
    if (row.geo_precision === "NONE") {
      deps.log.info("GEO_UNRESOLVED", { code: "GEO_UNRESOLVED", fir_id: row.fir_id, ps_cd: row.ps_cd });
      deps.log.info("METRIC", { metric: "kavach_fir_geo_unresolved_total", fir_id: row.fir_id, ps_cd: row.ps_cd });
    }
    const changedAt = Date.parse(event.changed_at);
    deps.log.info("METRIC", {
      metric: "kavach_fir_event_stored",
      event_key: env.event_key,
      stored_version: row.record_version,
      geo_precision: row.geo_precision,
      event_to_store_ms: Number.isNaN(changedAt) ? null : Date.now() - changedAt,
      attempts,
    });
  }

  const base = createEventConsumer({
    consumer: FIR_CONSUMER,
    pool: deps.pool,
    schema: "kavach",
    dlq: deps.dlq,
    maxAttempts: deps.maxAttempts ?? 5,
    // the base's attempt n is 1-based; the legacy backoff index is attempt - 1
    retryDelay: (n) => delay(n - 1),
    isRetryable: (e) => (e instanceof FirHandlerError ? e.retryable : classify(e).retryable),
    logger: deps.log as EventLogger,
    async handle(env, client) {
      const st = inFlight.get(env.event_key) ?? { attempts: 0 };
      st.attempts += 1;
      inFlight.set(env.event_key, st);
      try {
        await enrichAndStore(env, client, st.attempts);
      } catch (e) {
        const c = classify(e);
        st.code = c.code;
        if (c.retryable && st.attempts < (deps.maxAttempts ?? 5)) {
          deps.log.warn("fir event retry", { event_key: env.event_key, attempt: st.attempts, error_code: c.code, reason: c.message });
        }
        throw new FirHandlerError(c.code, c.message, c.retryable);
      }
    },
  });

  async function process(input: Buffer | string | object, meta?: { topic?: string }): Promise<ProcessOutcome> {
    const outcome: ConsumeOutcome = await base.handleMessage(input, meta ?? { topic: FIR_EVENT_TOPIC });
    let key = "";
    try {
      const v = Buffer.isBuffer(input) || typeof input === "string" ? JSON.parse(String(input)) : input;
      key = typeof (v as { event_key?: unknown })?.event_key === "string" ? (v as { event_key: string }).event_key : "";
    } catch {
      key = "";
    }
    const st = key ? inFlight.get(key) : undefined;
    if (key) inFlight.delete(key);
    if (outcome === "duplicate") {
      deps.log.info("METRIC", { metric: "kavach_fir_events_duplicate_total", event_key: key }); // T-EV-01
      return "DUPLICATE_SKIPPED";
    }
    if (outcome === "dead-lettered") {
      const code = st?.code ?? "VALIDATION_ERROR"; // the handler never ran: the envelope failed the catalogue schema
      const attempts = st?.attempts ?? 1;
      deps.log.error("EVENT_ENRICHMENT_FAILED", { event_key: key, error_code: code, attempts });
      deps.log.info("METRIC", { metric: "kavach_fir_event_dead_lettered", event_key: key, error_code: code, attempts });
      return "DEAD_LETTERED";
    }
    return "STORED";
  }

  return {
    name: base.name,
    process,
    async handleMessage(input, meta) {
      const o = await process(input, meta);
      return o === "STORED" ? "processed" : o === "DUPLICATE_SKIPPED" ? "duplicate" : "dead-lettered";
    },
  };
}
