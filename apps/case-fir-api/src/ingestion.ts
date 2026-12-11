// CCTNS ingestion inside case-fir (ADR-006 D-P4-2): the cursor poller (packages/api-integrations cctns-poller) writes
// cctns.fir.v1 envelopes to case_fir.event_outbox in the same transaction that advances case_fir.connector_cursor; the
// api-core outbox relay publishes them (kicked after each commit, on OUTBOX_RELAY_INTERVAL_MS, and on POST
// /internal/outbox/sweep). Without a transport the relay is disabled and the events wait in the outbox.
import type { Pool } from "pg";
import { AUDIT_EVENT_TOPICS, createOutboxRelay, type EventTransport, type OutboxRelay, type SweepResult } from "@puda/api-core";
import {
  createCursorPoller,
  createDeadLetterQueue,
  createRetryHandler,
  type CursorPoller,
  type CursorPollerConnector,
  type PollerStatus,
} from "@puda/api-integrations";
import { ENTITY_TOPICS, type FirObservationSource } from "./entity-observations";
import { CASE_FIR_SCHEMA, FIR_TOPICS, outboxSink } from "./fir-events";

/** Every topic case-fir produces (cctns.fir.v1, audit.event.v1) and their DLQs: created before the relay publishes. */
export const CASE_FIR_TOPICS: readonly string[] = [...FIR_TOPICS, ...AUDIT_EVENT_TOPICS];

type LogFn = (message: string, fields?: Record<string, unknown>) => void;
export interface Logger {
  info: LogFn;
  warn: LogFn;
  error: LogFn;
}

export interface IngestionDeps {
  pool: Pool;
  connector: CursorPollerConnector;
  /** null: relay disabled (EVENT_TRANSPORT unset) */
  transport: EventTransport | null;
  /** 0: no interval (on demand only) */
  pollIntervalMs: number;
  /** 0: no interval (kick after commit + on demand) */
  relayIntervalMs: number;
  log: Logger;
  /** tests shorten the poller's backoff */
  retry?: { calculateDelay(attempt: number): number };
  /** D-P5-2: fingerprinter + getFir → entity.observed.v1 for FIR accused; null/undefined → no observations */
  observations?: FirObservationSource | null;
}

export interface Ingestion {
  poller: CursorPoller;
  relay: OutboxRelay | null;
  /** starts the poll interval now and the relay once the topics exist (background; never throws) */
  start(): Promise<void>;
  /** one poll cycle now (POST /internal/cctns/poll) */
  pollNow(): Promise<PollerStatus>;
  /** one relay sweep now (POST /internal/outbox/sweep); null when the relay is disabled */
  sweepNow(): Promise<SweepResult | null>;
  relayReady(): boolean;
  stop(): Promise<void>;
}

export function createIngestion(d: IngestionDeps): Ingestion {
  const relay = d.transport
    ? createOutboxRelay({ pool: d.pool, transport: d.transport, schema: CASE_FIR_SCHEMA, intervalMs: d.relayIntervalMs || 1000, logger: d.log })
    : null;
  let ready = false;
  let stopping = false;
  let topicsLoop: Promise<void> | null = null;
  const topics: string[] = [...CASE_FIR_TOPICS, ...(d.observations ? ENTITY_TOPICS : [])];
  const poller = createCursorPoller({
    connector: d.connector,
    schema: CASE_FIR_SCHEMA,
    sink: outboxSink({ observations: d.observations ?? null, pool: d.pool }),
    // a kick before the topics exist would only burn publish attempts; the interval / first sweep picks those rows up
    afterCommit: () => {
      if (ready) relay?.kick();
    },
    pool: d.pool,
    deadLetter: createDeadLetterQueue({ queryFn: (text, params) => d.pool.query(text, params), tableName: `${CASE_FIR_SCHEMA}.connector_dead_letter` }),
    retry: d.retry ?? createRetryHandler({ maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 30000, jitterFactor: 0.5 }),
    intervalMs: d.pollIntervalMs || 5000,
    log: d.log,
  });

  /** Topics first (auto-create is off on the platform brokers), then the relay; retried until it works or stop(). */
  async function startRelay(): Promise<void> {
    if (!relay || !d.transport) return;
    for (let attempt = 0; !stopping; attempt++) {
      try {
        await d.transport.ensureTopics(topics);
        break;
      } catch (e) {
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
        d.log.warn("event transport ensureTopics failed; retrying", { topics, attempt: attempt + 1, delay_ms: delay, error: (e as Error).message });
        await new Promise((r) => setTimeout(r, delay).unref?.());
      }
    }
    if (stopping) return;
    ready = true;
    if (d.relayIntervalMs > 0) relay.start();
    else relay.kick();
    d.log.info("case-fir outbox relay started", { schema: CASE_FIR_SCHEMA, interval_ms: d.relayIntervalMs });
  }

  return {
    poller,
    relay,
    async start() {
      stopping = false;
      if (!relay) d.log.info("case-fir outbox relay disabled: EVENT_TRANSPORT is not set; cctns.fir.v1 and audit.event.v1 events stay in case_fir.event_outbox", { schema: CASE_FIR_SCHEMA });
      topicsLoop = startRelay().catch((e) => d.log.error("case-fir outbox relay start failed", { error: (e as Error).message }));
      if (d.pollIntervalMs > 0) await poller.start();
      d.log.info("case-fir ingestion started", { connector: "cctns", mode: d.connector.mode, poll_interval_ms: d.pollIntervalMs, relay: relay ? "enabled" : "disabled" });
    },
    async pollNow() {
      await poller.runOnce();
      return poller.status();
    },
    async sweepNow() {
      if (!relay) return null;
      return relay.sweep();
    },
    relayReady: () => ready,
    async stop() {
      stopping = true;
      await poller.stop().catch(() => undefined); // finishes the running cycle (never inside the page transaction)
      if (topicsLoop) await topicsLoop;
      await relay?.stop().catch(() => undefined);
      await d.transport?.close().catch(() => undefined);
    },
  };
}
