// ADR-006 D-P4-1: the one transactional outbox (DDL, enqueue in the caller's transaction) and its relay.
import type { Pool, PoolClient } from "pg";
import { logError, logWarn } from "../logging/logger";
import type { PlatformEventEnvelope } from "./catalogue";
import { envelopeHeaders, orderingKeyOf, validatePlatformEvent } from "./envelope";
import { ENTITY_OBSERVED_TOPIC, withCanonicalFingerprints } from "../entity/observation";
import type { EventTransport } from "./transports";
import { SpanKind } from "@opentelemetry/api";
import { captureTraceContext, messagingAttributes, parentContextOf, traceHeadersOf, withMessagingSpan, type StoredTraceContext } from "./tracing";

export interface EventLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export const defaultEventLogger: EventLogger = { warn: logWarn, error: logError };

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** Quoted schema identifier; anything but a plain identifier is refused (it is interpolated into SQL). */
export function schemaIdent(schema: string): string {
  if (!IDENT.test(schema)) throw new Error(`invalid event schema name ${JSON.stringify(schema)}`);
  return `"${schema}"`;
}

/** The outboxDdl() column added by D-P7-2 (each producer's NNN_outbox_trace_context.sql adds it to existing tables). */
export const OUTBOX_TRACE_CONTEXT_COLUMN = "  trace_context jsonb NULL,";

/**
 * SQL creating <schema>.event_outbox and <schema>.event_consumed; idempotent. The schema must already exist.
 * event_outbox.trace_context (D-P7-2) holds { traceparent, tracestate? } of the context that enqueued the row, or NULL.
 */
export function outboxDdl(schema: string): string {
  const s = schemaIdent(schema);
  return `
CREATE TABLE IF NOT EXISTS ${s}.event_outbox (
  id bigserial PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE,
  topic text NOT NULL,
  event_key text NOT NULL,
  ordering_key text NOT NULL,
  envelope jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz NULL,
  attempts int NOT NULL DEFAULT 0,
  last_error text NULL,
${OUTBOX_TRACE_CONTEXT_COLUMN}
  UNIQUE (topic, event_key)
);
CREATE INDEX IF NOT EXISTS event_outbox_pending_idx ON ${s}.event_outbox (topic, ordering_key, id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS ${s}.event_consumed (
  consumer text NOT NULL,
  topic text NOT NULL,
  event_key text NOT NULL,
  event_id uuid NOT NULL,
  consumed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, topic, event_key)
);
`;
}

export interface Queryable {
  query: PoolClient["query"];
}

/**
 * Inserts the validated envelope into <schema>.event_outbox inside the caller's transaction. Returns true when a row
 * was inserted, false when (topic, event_key) is already there. trace_context = traceparent / tracestate of the active
 * context (D-P7-2): the request span, or the CONSUMER span inside a consumer handler; NULL when no span is active.
 */
export async function enqueueEvent(client: Queryable, envelope: PlatformEventEnvelope<unknown>, opts: { schema: string }): Promise<boolean> {
  const topic = envelope?.schema;
  validatePlatformEvent(topic, envelope);
  const orderingKey = orderingKeyOf(topic, envelope);
  const r = await client.query(
    `INSERT INTO ${schemaIdent(opts.schema)}.event_outbox (event_id, topic, event_key, ordering_key, envelope, trace_context)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb) ON CONFLICT (topic, event_key) DO NOTHING`,
    [envelope.event_id, topic, envelope.event_key, orderingKey, JSON.stringify(envelope), traceContextParam()],
  );
  return (r.rowCount ?? 0) === 1;
}

function traceContextParam(): string | null {
  const tc = captureTraceContext();
  return tc ? JSON.stringify(tc) : null;
}

export interface OutboxRelayOptions {
  pool: Pick<Pool, "connect">;
  transport: EventTransport;
  schema: string;
  /** Rows claimed per sweep (default 100). */
  batchSize?: number;
  /** A row that failed this many times is held, and holds the later rows of its key (default 20). */
  maxAttempts?: number;
  /** start(): sweep interval (default 1000 ms). */
  intervalMs?: number;
  logger?: EventLogger;
}

export interface SweepResult {
  published: number;
  failed: number;
}

export interface OutboxRelay {
  sweep(): Promise<SweepResult>;
  /** Requests a sweep soon (after a commit); coalesces with one in flight. */
  kick(): void;
  start(): void;
  stop(): Promise<void>;
}

interface OutboxRow {
  id: string;
  topic: string;
  event_key: string;
  ordering_key: string;
  envelope: PlatformEventEnvelope;
  attempts: number;
  trace_context?: StoredTraceContext | null;
}

/**
 * Publishes unpublished outbox rows in id order. A transport error increments attempts, stores last_error, leaves the
 * row unpublished and holds the later rows of the same (topic, ordering key) for that sweep. One sweep per schema runs
 * at a time (transaction advisory lock), so per-key order also holds across relay instances.
 * D-P7-2: each publish runs in a PRODUCER span "publish <topic>" whose parent is the row's stored trace_context (a new
 * root when NULL); the message carries that span's traceparent / tracestate next to the envelope headers.
 */
export function createOutboxRelay(opts: OutboxRelayOptions): OutboxRelay {
  const s = schemaIdent(opts.schema);
  const batchSize = Math.max(1, opts.batchSize ?? 100);
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 20);
  const intervalMs = Math.max(10, opts.intervalMs ?? 1000);
  const log = opts.logger ?? defaultEventLogger;
  const lockKey = `puda.event_outbox:${opts.schema}`;

  async function sweep(): Promise<SweepResult> {
    const client = await opts.pool.connect();
    let published = 0;
    let failed = 0;
    try {
      await client.query("BEGIN");
      const lock = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [lockKey]);
      if (!lock.rows[0]?.ok) {
        await client.query("COMMIT");
        return { published, failed };
      }
      // Rows past maxAttempts are not retried and keep holding the later rows of their key (per-key order).
      const { rows } = await client.query<OutboxRow>(
        `SELECT o.id, o.topic, o.event_key, o.ordering_key, o.envelope, o.attempts, o.trace_context
           FROM ${s}.event_outbox o
          WHERE o.published_at IS NULL AND o.attempts < $2
            AND NOT EXISTS (SELECT 1 FROM ${s}.event_outbox h
                             WHERE h.published_at IS NULL AND h.attempts >= $2
                               AND h.topic = o.topic AND h.ordering_key = o.ordering_key AND h.id < o.id)
          ORDER BY o.id
          LIMIT $1
          FOR UPDATE OF o SKIP LOCKED`,
        [batchSize, maxAttempts],
      );
      const held = new Set<string>();
      for (const row of rows) {
        const k = `${row.topic}\u0000${row.ordering_key}`;
        if (held.has(k)) continue;
        try {
          // jsonb reorders keys: entity.observed.v1 fingerprints go out in the D-P5-1 order
          const wire = row.topic === ENTITY_OBSERVED_TOPIC ? withCanonicalFingerprints(row.envelope) : row.envelope;
          const attributes = messagingAttributes({
            system: opts.transport.system, destination: row.topic, messageId: row.envelope?.event_id, correlationId: row.envelope?.correlation_id,
          });
          // SpanKind.PRODUCER span per published row; parent = the stored trace_context (a new root for NULL)
          await withMessagingSpan(SpanKind.PRODUCER, `publish ${row.topic}`, parentContextOf(row.trace_context), attributes, () =>
            opts.transport.publish(row.topic, [
              { key: row.ordering_key, orderingKey: row.ordering_key, value: Buffer.from(JSON.stringify(wire)), headers: { ...envelopeHeaders(row.envelope), ...traceHeadersOf() } },
            ]),
          );
          await client.query(`UPDATE ${s}.event_outbox SET published_at = now() WHERE id = $1`, [row.id]);
          published++;
        } catch (e) {
          held.add(k);
          failed++;
          const message = String((e as Error)?.message ?? e).slice(0, 2000);
          await client.query(`UPDATE ${s}.event_outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1`, [row.id, message]);
          const attempts = Number(row.attempts) + 1;
          (attempts >= maxAttempts ? log.error : log.warn)("event.outbox.publish_failed", {
            schema: opts.schema, topic: row.topic, event_key: row.event_key, attempts, held: attempts >= maxAttempts, error: message,
          });
        }
      }
      await client.query("COMMIT");
      return { published, failed };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let again = false;
  let stopped = false;

  const runLoop = (): void => {
    if (running) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        try {
          const r = await sweep();
          // A full batch means more may be waiting.
          if (r.published + r.failed >= batchSize) again = true;
        } catch (e) {
          log.error("event.outbox.sweep_failed", { schema: opts.schema, error: String((e as Error)?.message ?? e) });
          again = false;
        }
      } while (again && !stopped);
    })().finally(() => {
      running = undefined;
    });
  };

  return {
    sweep,
    kick() {
      if (!stopped) runLoop();
    },
    start() {
      stopped = false;
      if (timer) return;
      timer = setInterval(runLoop, intervalMs);
      timer.unref?.();
      runLoop();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      if (running) await running;
    },
  };
}
