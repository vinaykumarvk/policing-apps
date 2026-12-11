// entity-registry runtime wiring (ADR-006 D-P5-3, D-P4-1): the api-core outbox relay for entity_registry.event_outbox
// (entity.resolved.v1, entity.linked.v1, audit.event.v1; on OUTBOX_RELAY_INTERVAL_MS, kicked after each commit and on
// POST /internal/outbox/sweep) and the entity.observed.v1 consumer (Kafka runner in process, or the Pub/Sub push route).
import type { Pool } from "pg";
import { createOutboxRelay, type EventConsumer, type EventLogger, type EventTransport, type OutboxRelay, type SweepResult } from "@puda/api-core";
import { createObservationConsumer, startObservationKafkaRunner } from "./consumer";
import { PRODUCED_TOPICS, REGISTRY_SCHEMA } from "./events";
import type { StationPaths } from "./scope";

export interface Logger extends EventLogger {
  info(message: string, fields?: Record<string, unknown>): void;
}

export interface RuntimeDeps {
  pool: Pool;
  /** null: EVENT_TRANSPORT unset → no consumer, no relay */
  transport: EventTransport | null;
  kind: "kafka" | "pubsub" | "memory" | null;
  brokers: string[];
  relayIntervalMs: number;
  stations: StationPaths;
  log: Logger;
}

export interface Runtime {
  relay: OutboxRelay | null;
  /** the consumer behind the push route (pubsub only) */
  pushConsumer: EventConsumer | null;
  kick(): void;
  sweepNow(): Promise<SweepResult | null>;
  relayReady(): boolean;
  consumerRunning: (() => boolean) | null;
  start(): void;
  stop(): Promise<void>;
}

export function createRuntime(d: RuntimeDeps): Runtime {
  const relay = d.transport ? createOutboxRelay({ pool: d.pool, transport: d.transport, schema: REGISTRY_SCHEMA, intervalMs: d.relayIntervalMs || 1000, logger: d.log }) : null;
  let ready = false;
  let stopping = false;
  let topicsLoop: Promise<void> | null = null;
  const kick = () => {
    if (ready) relay?.kick();
  };
  const consumer = d.transport ? createObservationConsumer({ pool: d.pool, dlq: d.transport, stations: d.stations, logger: d.log, afterCommit: kick }) : null;
  let runner: ReturnType<typeof startObservationKafkaRunner> | null = null;

  async function startRelay(): Promise<void> {
    if (!relay || !d.transport) return;
    for (let attempt = 0; !stopping; attempt++) {
      try {
        await d.transport.ensureTopics([...PRODUCED_TOPICS]);
        break;
      } catch (e) {
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
        d.log.warn("event transport ensureTopics failed; retrying", { attempt: attempt + 1, delay_ms: delay, error: (e as Error).message });
        await new Promise((r) => setTimeout(r, delay).unref?.());
      }
    }
    if (stopping) return;
    ready = true;
    if (d.relayIntervalMs > 0) relay.start();
    else relay.kick();
    d.log.info("entity-registry outbox relay started", { schema: REGISTRY_SCHEMA, interval_ms: d.relayIntervalMs });
  }

  return {
    relay,
    pushConsumer: d.kind === "pubsub" ? consumer : null,
    kick,
    sweepNow: async () => (relay ? relay.sweep() : null),
    relayReady: () => ready,
    consumerRunning: d.kind === "kafka" ? () => runner?.running() ?? false : null,
    start() {
      stopping = false;
      if (!relay) d.log.info("entity-registry relay and consumer disabled: EVENT_TRANSPORT is not set", { schema: REGISTRY_SCHEMA });
      topicsLoop = startRelay().catch((e) => d.log.error("entity-registry outbox relay start failed", { error: (e as Error).message }));
      if (d.kind === "kafka" && consumer && d.transport) runner = startObservationKafkaRunner({ consumer, brokers: d.brokers, transport: d.transport, log: d.log });
    },
    async stop() {
      stopping = true;
      await runner?.stop().catch(() => undefined);
      if (topicsLoop) await topicsLoop;
      await relay?.stop().catch(() => undefined);
      await d.transport?.close().catch(() => undefined);
    },
  };
}
