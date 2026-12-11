// read-side runtime wiring (ADR-006 D-P5-4, D-P4-1): the api-core outbox relay for read_side.event_outbox
// (audit.event.v1; on OUTBOX_RELAY_INTERVAL_MS, kicked after each audited read and on POST /internal/outbox/sweep) and
// the five consumers (Kafka runner in process, or the Pub/Sub push routes).
import type { Pool } from "pg";
import { createOutboxRelay, type EventConsumer, type EventLogger, type EventTransport, type OutboxRelay, type SweepResult } from "@puda/api-core";
import { createReadSideConsumers, startReadSideKafkaRunner } from "./consumer";
import { PRODUCED_TOPICS, READSIDE_SCHEMA } from "./events";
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
  /** the consumers behind the push routes (pubsub only) */
  pushConsumers: Map<string, EventConsumer> | null;
  kick(): void;
  sweepNow(): Promise<SweepResult | null>;
  relayReady(): boolean;
  consumerRunning: (() => boolean) | null;
  start(): void;
  stop(): Promise<void>;
}

export function createRuntime(d: RuntimeDeps): Runtime {
  const relay = d.transport ? createOutboxRelay({ pool: d.pool, transport: d.transport, schema: READSIDE_SCHEMA, intervalMs: d.relayIntervalMs || 1000, logger: d.log }) : null;
  let ready = false;
  let stopping = false;
  let topicsLoop: Promise<void> | null = null;
  const kick = () => {
    if (ready) relay?.kick();
  };
  const consumers = d.transport ? createReadSideConsumers({ pool: d.pool, dlq: d.transport, stations: d.stations, logger: d.log }) : null;
  let runner: ReturnType<typeof startReadSideKafkaRunner> | null = null;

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
    d.log.info("read-side outbox relay started", { schema: READSIDE_SCHEMA, interval_ms: d.relayIntervalMs });
  }

  return {
    relay,
    pushConsumers: d.kind === "pubsub" ? consumers : null,
    kick,
    sweepNow: async () => (relay ? relay.sweep() : null),
    relayReady: () => ready,
    consumerRunning: d.kind === "kafka" ? () => runner?.running() ?? false : null,
    start() {
      stopping = false;
      if (!relay) d.log.info("read-side relay and consumers disabled: EVENT_TRANSPORT is not set", { schema: READSIDE_SCHEMA });
      topicsLoop = startRelay().catch((e) => d.log.error("read-side outbox relay start failed", { error: (e as Error).message }));
      if (d.kind === "kafka" && consumers && d.transport) runner = startReadSideKafkaRunner({ consumers, brokers: d.brokers, transport: d.transport, log: d.log });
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
