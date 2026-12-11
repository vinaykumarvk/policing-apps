// Read-side consumers (ADR-006 D-P5-4). api-core createEventConsumer with consumer id "read-models": one transaction
// marks (consumer, topic, event_key) consumed in read_side.event_consumed and applies the event (projections.ts), so a
// redelivered event is a duplicate and a replayed or stale version is ignored by the version gates. One consumer per
// topic: cctns.fir.v1, forensic.finding.v1, entity.observed.v1, entity.resolved.v1, entity.linked.v1. Runners: Kafka
// (EVENT_TRANSPORT=kafka, in the service process, consumer group read-models) or the Pub/Sub push routes
// POST /internal/pubsub/<topic> (EVENT_TRANSPORT=pubsub, Google OIDC for INTERNAL_OIDC_AUDIENCE).
// Logs carry topic and event key only, never a payload.
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  createEventConsumer,
  registerPubSubPush,
  runKafkaConsumer,
  type EventConsumer,
  type EventLogger,
  type EventTransport,
  type PlatformEventEnvelope,
  type PushTokenVerifier,
} from "@puda/api-core";
import { CONSUMED_TOPICS, CONSUMED_TOPICS_WITH_DLQ, CONSUMER_ID, READSIDE_SCHEMA } from "./events";
import { applyEvent, type EnvelopeLike } from "./projections";
import type { StationPaths } from "./scope";

export const pushPathOf = (topic: string): string => `/internal/pubsub/${topic}`;
export const PUSH_PATHS: readonly string[] = CONSUMED_TOPICS.map(pushPathOf);

export interface ReadSideConsumerOptions {
  pool: Pick<Pool, "connect">;
  dlq: EventTransport;
  stations: StationPaths;
  logger: EventLogger;
  maxAttempts?: number;
}

/** One idempotent consumer per consumed topic (all under consumer id read-models), keyed by topic. */
export function createReadSideConsumers(o: ReadSideConsumerOptions): Map<string, EventConsumer> {
  const out = new Map<string, EventConsumer>();
  for (const topic of CONSUMED_TOPICS) {
    const inner = createEventConsumer({
      consumer: CONSUMER_ID,
      pool: o.pool,
      schema: READSIDE_SCHEMA,
      dlq: o.dlq,
      logger: o.logger,
      maxAttempts: o.maxAttempts ?? 5,
      retryDelay: (n) => Math.min(5000, 200 * 2 ** (n - 1)),
      handle: async (envelope: PlatformEventEnvelope, client) => {
        await applyEvent(client, envelope as unknown as EnvelopeLike, o.stations);
      },
    });
    // The topic is the route's / subscription's, whatever the message claims: a mismatching envelope is dead-lettered.
    out.set(topic, { name: inner.name, handleMessage: (input) => inner.handleMessage(input, { topic }) });
  }
  return out;
}

/** Mounts POST /internal/pubsub/<topic> for every consumed topic (OIDC-verified by api-core registerPubSubPush). */
export function registerReadSidePush(app: FastifyInstance, consumers: ReadonlyMap<string, EventConsumer>, audience: string, verifyToken?: PushTokenVerifier): void {
  for (const [topic, consumer] of consumers) {
    registerPubSubPush(app, consumer, { path: pushPathOf(topic), audience, ...(verifyToken ? { verifyToken } : {}) });
  }
}

/**
 * EVENT_TRANSPORT=kafka: runs consumer group "read-models" on the five topics in the service process. Topics first
 * (auto-create is off on the platform brokers), retried in the background until it works or stop(); never throws.
 */
export function startReadSideKafkaRunner(o: {
  consumers: ReadonlyMap<string, EventConsumer>;
  brokers: string[];
  transport: EventTransport;
  log: { info: (m: string, f?: Record<string, unknown>) => void; warn: (m: string, f?: Record<string, unknown>) => void } & EventLogger;
}): { stop(): Promise<void>; running(): boolean } {
  let stopping = false;
  let runner: { stop(): Promise<void> } | null = null;
  // One Kafka consumer for all five topics; each message goes to its topic's consumer.
  const dispatch: EventConsumer = {
    name: CONSUMER_ID,
    async handleMessage(input, meta) {
      const c = meta?.topic ? o.consumers.get(meta.topic) : undefined;
      if (!c) throw new Error(`no read-side consumer for topic ${meta?.topic ?? "(none)"}`);
      return c.handleMessage(input, meta);
    },
  };
  const started = (async () => {
    for (let attempt = 0; !stopping; attempt++) {
      try {
        await o.transport.ensureTopics([...CONSUMED_TOPICS_WITH_DLQ]);
        runner = await runKafkaConsumer(dispatch, {
          brokers: o.brokers,
          groupId: CONSUMER_ID,
          topics: [...CONSUMED_TOPICS],
          clientId: `${CONSUMER_ID}-consumer`,
          fromBeginning: true,
          logger: o.log,
        });
        if (stopping) await runner.stop().catch(() => undefined);
        else o.log.info("read-side consumers started", { consumer: CONSUMER_ID, topics: [...CONSUMED_TOPICS] });
        return;
      } catch (e) {
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
        o.log.warn("read-side consumer start failed; retrying", { attempt: attempt + 1, delay_ms: delay, error: (e as Error).message });
        await new Promise((r) => setTimeout(r, delay).unref?.());
      }
    }
  })();
  return {
    running: () => runner !== null && !stopping,
    async stop() {
      stopping = true;
      await started;
      await runner?.stop().catch(() => undefined);
    },
  };
}
