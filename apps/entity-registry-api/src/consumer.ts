// entity.observed.v1 consumer (ADR-006 D-P5-3). api-core createEventConsumer, consumer id "entity-registry": one
// transaction marks (consumer, topic, event_key) consumed in entity_registry.event_consumed and applies the observation,
// so a redelivered event is a duplicate and a replayed record_version is ignored by applyObservation. Runners: Kafka
// (EVENT_TRANSPORT=kafka, in the service process) or the Pub/Sub push route POST /internal/pubsub/entity.observed.v1
// (EVENT_TRANSPORT=pubsub, Google OIDC for INTERNAL_OIDC_AUDIENCE). Logs carry the source key only, never a fingerprint.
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
import { OBSERVED_TOPIC, REGISTRY_SCHEMA, REGISTRY_SERVICE } from "./events";
import { applyObservation, type ObservedData } from "./registry";
import type { StationPaths } from "./scope";

export const CONSUMER_ID = REGISTRY_SERVICE;
export const OBSERVED_TOPICS: readonly string[] = [OBSERVED_TOPIC, `${OBSERVED_TOPIC}.dlq`];
export const OBSERVED_PUSH_PATH = `/internal/pubsub/${OBSERVED_TOPIC}`;

export interface ObservationConsumerOptions {
  pool: Pick<Pool, "connect">;
  dlq: EventTransport;
  stations: StationPaths;
  logger: EventLogger;
  /** called after each committed transaction (kicks the outbox relay) */
  afterCommit?: () => void;
  maxAttempts?: number;
}

export function createObservationConsumer(o: ObservationConsumerOptions): EventConsumer {
  const inner = createEventConsumer({
    consumer: CONSUMER_ID,
    pool: o.pool,
    schema: REGISTRY_SCHEMA,
    dlq: o.dlq,
    logger: o.logger,
    maxAttempts: o.maxAttempts ?? 5,
    retryDelay: (n) => Math.min(5000, 200 * 2 ** (n - 1)),
    handle: async (envelope: PlatformEventEnvelope, client) => {
      await applyObservation(client, envelope.data as unknown as ObservedData, envelope as unknown as { scope: { nodes: string[] }; correlation_id: string }, o.stations);
    },
  });
  return {
    name: inner.name,
    async handleMessage(input, meta) {
      const outcome = await inner.handleMessage(input, meta);
      if (outcome === "processed") o.afterCommit?.();
      return outcome;
    },
  };
}

/** Mounts POST /internal/pubsub/entity.observed.v1 (OIDC-verified by api-core registerPubSubPush). */
export function registerObservationPush(app: FastifyInstance, consumer: EventConsumer, audience: string, verifyToken?: PushTokenVerifier): void {
  registerPubSubPush(app, consumer, { path: OBSERVED_PUSH_PATH, audience, ...(verifyToken ? { verifyToken } : {}) });
}

/**
 * EVENT_TRANSPORT=kafka: runs the consumer group "entity-registry" in the service process. Topics first (auto-create is
 * off on the platform brokers), retried in the background until it works or stop(); never throws.
 */
export function startObservationKafkaRunner(o: {
  consumer: EventConsumer;
  brokers: string[];
  transport: EventTransport;
  log: { info: (m: string, f?: Record<string, unknown>) => void; warn: (m: string, f?: Record<string, unknown>) => void } & EventLogger;
}): { stop(): Promise<void>; running(): boolean } {
  let stopping = false;
  let runner: { stop(): Promise<void> } | null = null;
  const started = (async () => {
    for (let attempt = 0; !stopping; attempt++) {
      try {
        await o.transport.ensureTopics([...OBSERVED_TOPICS]);
        runner = await runKafkaConsumer(o.consumer, { brokers: o.brokers, groupId: CONSUMER_ID, topics: [OBSERVED_TOPIC], clientId: `${CONSUMER_ID}-consumer`, fromBeginning: true, logger: o.log });
        if (stopping) await runner.stop().catch(() => undefined);
        else o.log.info("entity-registry entity.observed.v1 consumer started", { consumer: CONSUMER_ID, topic: OBSERVED_TOPIC });
        return;
      } catch (e) {
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
        o.log.warn("entity-registry consumer start failed; retrying", { attempt: attempt + 1, delay_ms: delay, error: (e as Error).message });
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
