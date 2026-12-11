// platform-api outbox relay (ADR-006 D-P4-1 / D-P4-4): the api-core relay publishes platform.event_outbox rows
// in-process — on OUTBOX_RELAY_INTERVAL_MS and kicked after each commit that enqueued an audit.event.v1 — and on POST
// /internal/outbox/sweep. With EVENT_TRANSPORT unset the relay is disabled (one startup line) and the events wait in
// the outbox; the server still starts.
import type { Pool } from "pg";
import {
  AUDIT_EVENT_TOPICS,
  createOutboxRelay,
  logError,
  logInfo,
  logWarn,
  transportFromEnv,
  type EventTransport,
  type OutboxRelay,
  type SweepResult,
} from "@puda/api-core";
import { PLATFORM_EVENT_SCHEMA } from "./audit-events";

/** Sweep interval when OUTBOX_RELAY_INTERVAL_MS is unset (kick-after-commit publishes sooner). */
const DEFAULT_RELAY_INTERVAL_MS = 5000;

export interface PlatformRelay {
  /** requests a sweep soon (after a commit); a no-op until the topics exist */
  kick(): void;
  /** one sweep now; null when the relay is disabled */
  sweep(): Promise<SweepResult | null>;
  enabled: boolean;
  stop(): Promise<void>;
}

export interface StartRelayOptions {
  pool: Pool;
  env?: NodeJS.ProcessEnv;
  /** injected transport (tests); default transportFromEnv(env) when EVENT_TRANSPORT is set */
  transport?: EventTransport;
  log?: (line: string) => void;
}

/** A relay that does nothing (EVENT_TRANSPORT unset). */
export const disabledRelay: PlatformRelay = { kick: () => undefined, sweep: async () => null, enabled: false, stop: async () => undefined };

/** Starts the relay (topics first — auto-create is off on the platform brokers); never throws. */
export function startOutboxRelay(opts: StartRelayOptions): PlatformRelay {
  const env = opts.env ?? process.env;
  if (!opts.transport && !(env.EVENT_TRANSPORT ?? "").trim()) {
    logInfo("platform-api outbox relay disabled: EVENT_TRANSPORT is not set; audit.event.v1 events stay in platform.event_outbox", {
      schema: PLATFORM_EVENT_SCHEMA,
    });
    return disabledRelay;
  }
  const transport = opts.transport ?? transportFromEnv(env);
  const intervalMs = Number(env.OUTBOX_RELAY_INTERVAL_MS) > 0 ? Number(env.OUTBOX_RELAY_INTERVAL_MS) : DEFAULT_RELAY_INTERVAL_MS;
  const relay: OutboxRelay = createOutboxRelay({ pool: opts.pool, transport, schema: PLATFORM_EVENT_SCHEMA, intervalMs, logger: { warn: logWarn, error: logError } });
  let ready = false;
  let stopping = false;
  const starting = (async () => {
    for (let attempt = 0; !stopping; attempt++) {
      try {
        await transport.ensureTopics([...AUDIT_EVENT_TOPICS]);
        break;
      } catch (e) {
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
        logWarn("event transport ensureTopics failed; retrying", { topics: AUDIT_EVENT_TOPICS, attempt: attempt + 1, delay_ms: delay, error: (e as Error).message });
        await new Promise((res) => setTimeout(res, delay).unref?.());
      }
    }
    if (stopping) return;
    ready = true;
    relay.start();
    logInfo("platform-api outbox relay started", { schema: PLATFORM_EVENT_SCHEMA, interval_ms: intervalMs });
  })().catch((e) => logError("platform-api outbox relay start failed", { error: (e as Error).message }));

  return {
    enabled: true,
    kick() {
      if (ready) relay.kick();
    },
    sweep: () => relay.sweep(),
    async stop() {
      stopping = true;
      await starting;
      await relay.stop().catch(() => undefined);
      await transport.close().catch(() => undefined);
    },
  };
}
