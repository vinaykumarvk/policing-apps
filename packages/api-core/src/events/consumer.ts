// ADR-006 D-P4-1: idempotent consumer base (generalises kavach's consumed_event + DLQ semantics) and the Kafka runner.
import type { Pool, PoolClient } from "pg";
import type { PlatformEventEnvelope } from "./catalogue";
import { dlqTopic, envelopeHeaders, EventContractError, isEventContractError, orderingKeyOf, validatePlatformEvent } from "./envelope";
import { defaultEventLogger, schemaIdent, type EventLogger } from "./outbox";
import { createKafkaClient, type EventTransport } from "./transports";
import { SpanKind } from "@opentelemetry/api";
import { headersToStrings, messagingAttributes, parentContextOf, TRACEPARENT_HEADER, TRACESTATE_HEADER, withMessagingSpan } from "./tracing";

export type ConsumeOutcome = "processed" | "duplicate" | "dead-lettered";

export interface EventConsumerOptions {
  /** Consumer name; the idempotency key is (consumer, topic, event_key). */
  consumer: string;
  pool: Pick<Pool, "connect">;
  schema: string;
  /** Runs inside the transaction that marks the event consumed; a throw rolls both back. */
  handle(envelope: PlatformEventEnvelope, client: PoolClient): Promise<void>;
  /** Handler attempts before the event is dead-lettered (default 5). */
  maxAttempts?: number;
  /** Where <topic>.dlq messages are published. */
  dlq: EventTransport;
  /** Delay before retry n is n * retryDelayMs (default 50). */
  retryDelayMs?: number;
  /** Delay before retry n (1-based), overriding retryDelayMs (e.g. exponential backoff). */
  retryDelay?: (attempt: number) => number;
  /**
   * A handler error for which this returns false is dead-lettered at once (attempts = the attempt it failed on)
   * instead of being retried up to maxAttempts. Default: every error is retried.
   */
  isRetryable?: (error: unknown) => boolean;
  logger?: EventLogger;
}

export interface HandleMessageMeta {
  /** Topic the message arrived on (Kafka) or the schema attribute (Pub/Sub); the envelope must match it. */
  topic?: string;
  /**
   * Kafka message headers (as strings) or Pub/Sub attributes (D-P7-2). A valid traceparent (+ tracestate) is the
   * parent of the CONSUMER span; both are kept on a <topic>.dlq message.
   */
  headers?: Record<string, string>;
  /** messaging.system of the CONSUMER span: "kafka" (runKafkaConsumer) | "gcp_pubsub" (registerPubSubPush). */
  messagingSystem?: string;
}

export interface EventConsumer {
  readonly name: string;
  handleMessage(input: Buffer | string | object, meta?: HandleMessageMeta): Promise<ConsumeOutcome>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Marks a failure that happened before the handler ran (database), so it is not dead-lettered. */
class InfraError extends Error {
  constructor(readonly inner: unknown) {
    super(String((inner as Error)?.message ?? inner));
  }
}

export function createEventConsumer(opts: EventConsumerOptions): EventConsumer {
  const s = schemaIdent(opts.schema);
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 5);
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? 50);
  const log = opts.logger ?? defaultEventLogger;

  async function deadLetter(
    topic: string,
    raw: Buffer,
    env: Partial<PlatformEventEnvelope> | undefined,
    error: string,
    attempts: number,
    inbound: Record<string, string> | undefined,
  ): Promise<ConsumeOutcome> {
    let key = "";
    try {
      key = env ? orderingKeyOf(topic, env) : "";
    } catch {
      key = typeof env?.event_key === "string" ? env.event_key : "";
    }
    const headers: Record<string, string> = {};
    for (const h of ["schema", "producer", "event_id", "correlation_id"] as const) {
      const v = env?.[h];
      if (typeof v === "string") headers[h] = v;
    }
    headers.error = error.slice(0, 2000);
    headers.attempts = String(attempts);
    headers.consumer = opts.consumer;
    // D-P7-2: the dead-lettered message keeps the trace context it arrived with
    for (const h of [TRACEPARENT_HEADER, TRACESTATE_HEADER]) {
      const v = inbound?.[h];
      if (typeof v === "string" && v) headers[h] = v;
    }
    // A DLQ publish failure propagates: the message is not acknowledged and is redelivered.
    await opts.dlq.publish(dlqTopic(topic), [{ key, orderingKey: key, value: raw, headers }]);
    log.warn("event.consumer.dead_lettered", { consumer: opts.consumer, topic, event_key: env?.event_key, attempts, error: headers.error });
    return "dead-lettered";
  }

  async function attempt(topic: string, envelope: PlatformEventEnvelope): Promise<ConsumeOutcome> {
    let client: PoolClient;
    try {
      client = (await opts.pool.connect()) as PoolClient;
    } catch (e) {
      throw new InfraError(e);
    }
    try {
      try {
        await client.query("BEGIN");
        const r = await client.query(
          `INSERT INTO ${s}.event_consumed (consumer, topic, event_key, event_id) VALUES ($1, $2, $3, $4)
           ON CONFLICT (consumer, topic, event_key) DO NOTHING`,
          [opts.consumer, topic, envelope.event_key, envelope.event_id],
        );
        if ((r.rowCount ?? 0) === 0) {
          await client.query("ROLLBACK");
          return "duplicate";
        }
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new InfraError(e);
      }
      try {
        await opts.handle(envelope, client);
        await client.query("COMMIT");
        return "processed";
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      }
    } finally {
      client.release();
    }
  }

  async function handleMessage(input: Buffer | string | object, meta: HandleMessageMeta = {}): Promise<ConsumeOutcome> {
    const raw = Buffer.isBuffer(input) ? input : Buffer.from(typeof input === "string" ? input : JSON.stringify(input));
    let parsed: unknown;
    let parseError: string | undefined;
    if (Buffer.isBuffer(input) || typeof input === "string") {
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch (e) {
        parseError = `not JSON: ${(e as Error).message}`;
      }
    } else {
      parsed = input;
    }
    const env = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Partial<PlatformEventEnvelope>) : undefined;
    const topic = meta.topic ?? (typeof env?.schema === "string" ? env.schema : undefined);
    if (!topic) throw new EventContractError(undefined, parseError ?? "message carries no topic (schema)");
    // D-P7-2: SpanKind.CONSUMER span "process <topic>", parent = a valid inbound traceparent, else a new root; the
    // handler (and any outbox row it writes) runs inside it.
    const attributes = messagingAttributes({ system: meta.messagingSystem, destination: topic, messageId: env?.event_id, correlationId: env?.correlation_id });
    return withMessagingSpan(SpanKind.CONSUMER, `process ${topic}`, parentContextOf(meta.headers), attributes, () =>
      settle(topic, raw, env, parseError, meta.headers),
    );
  }

  async function settle(
    topic: string,
    raw: Buffer,
    env: Partial<PlatformEventEnvelope> | undefined,
    parseError: string | undefined,
    inbound: Record<string, string> | undefined,
  ): Promise<ConsumeOutcome> {
    if (parseError || !env) return deadLetter(topic, raw, undefined, parseError ?? "envelope is not an object", 0, inbound);

    let envelope: PlatformEventEnvelope;
    try {
      envelope = validatePlatformEvent(topic, env);
    } catch (e) {
      if (!isEventContractError(e)) throw e;
      return deadLetter(topic, raw, env, (e as Error).message, 0, inbound);
    }

    let lastError: unknown;
    let attempts = 0;
    for (let n = 1; n <= maxAttempts; n++) {
      attempts = n;
      try {
        return await attempt(topic, envelope);
      } catch (e) {
        if (e instanceof InfraError) throw e.inner;
        lastError = e;
        const retryable = opts.isRetryable ? opts.isRetryable(e) : true;
        log.warn("event.consumer.handler_failed", { consumer: opts.consumer, topic, event_key: envelope.event_key, attempt: n, retryable, error: String((e as Error)?.message ?? e) });
        if (!retryable) break;
        if (n < maxAttempts) {
          const delay = opts.retryDelay ? Math.max(0, opts.retryDelay(n)) : n * retryDelayMs;
          if (delay > 0) await sleep(delay);
        }
      }
    }
    return deadLetter(topic, raw, envelope, String((lastError as Error)?.message ?? lastError), attempts, inbound);
  }

  return { name: opts.consumer, handleMessage };
}

export interface RunKafkaConsumerOptions {
  brokers: string[];
  groupId: string;
  topics: string[];
  clientId?: string;
  /** A new consumer group starts at the earliest offset (default true). */
  fromBeginning?: boolean;
  logger?: EventLogger;
}

/**
 * Runs `consumer` on a Kafka consumer group. Auto-commit is off: a message's offset is committed only after
 * handleMessage resolves (processed / duplicate / dead-lettered); a throw leaves it uncommitted for redelivery.
 */
export async function runKafkaConsumer(consumer: EventConsumer, opts: RunKafkaConsumerOptions): Promise<{ stop(): Promise<void> }> {
  const log = opts.logger ?? defaultEventLogger;
  const kafka = createKafkaClient({ brokers: opts.brokers, clientId: opts.clientId ?? `${opts.groupId}-consumer` });
  const kc = kafka.consumer({ groupId: opts.groupId });
  await kc.connect();
  try {
    for (const topic of opts.topics) await kc.subscribe({ topic, fromBeginning: opts.fromBeginning ?? true });
    await kc.run({
      autoCommit: false,
      eachMessage: async ({ topic, partition, message }) => {
        try {
          await consumer.handleMessage(message.value ?? Buffer.alloc(0), { topic, headers: headersToStrings(message.headers), messagingSystem: "kafka" });
        } catch (e) {
          log.error("event.consumer.message_failed", { consumer: consumer.name, topic, partition, offset: message.offset, error: String((e as Error)?.message ?? e) });
          throw e;
        }
        await kc.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
      },
    });
  } catch (e) {
    await kc.disconnect().catch(() => undefined);
    throw e;
  }
  return {
    async stop() {
      await kc.disconnect();
    },
  };
}
