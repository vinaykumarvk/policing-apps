// kavach outbox relay (ADR-006 D-P4-1 / D-P4-4): the api-core relay publishes kavach.event_outbox rows (audit.event.v1)
// in-process in api mode — on OUTBOX_RELAY_INTERVAL_MS and kicked after a commit that enqueued events — and on demand via
// POST /internal/outbox/sweep (Cloud Scheduler, OIDC). With EVENT_TRANSPORT unset the relay is disabled (one startup
// log line) and the events wait in the outbox. The worker does not run a relay: its job audit rows land in the same
// kavach.event_outbox and the api relay (interval / sweep) publishes them; one sweep per schema runs at a time anyway.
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
import { KAVACH_EVENT_SCHEMA } from "./audit-events";

let relay: OutboxRelay | null = null;
let transport: EventTransport | null = null;
let ready = false;
let stopping = false;
let starting: Promise<void> | null = null;

const log = { warn: logWarn, error: logError };
/** Sweep interval when OUTBOX_RELAY_INTERVAL_MS is unset (kick-after-commit publishes sooner). */
const DEFAULT_RELAY_INTERVAL_MS = 5000;

/** Requests a sweep soon (after a commit that enqueued events); a no-op while the relay is disabled or starting. */
export function kickOutboxRelay(): void {
  if (relay && ready) relay.kick();
}

/** One sweep now; null when the relay is disabled. */
export async function sweepOutbox(): Promise<SweepResult | null> {
  return relay ? relay.sweep() : null;
}

export interface StartRelayOptions {
  pool: Pool;
  env?: NodeJS.ProcessEnv;
  /** injected transport (tests); default transportFromEnv(env) when EVENT_TRANSPORT is set */
  transport?: EventTransport;
}

/** Starts the relay (topics first — auto-create is off on the platform brokers); never throws. */
export function startOutboxRelay(opts: StartRelayOptions): void {
  const env = opts.env ?? process.env;
  if (relay) return;
  if (!opts.transport && !(env.EVENT_TRANSPORT ?? "").trim()) {
    logInfo("kavach outbox relay disabled: EVENT_TRANSPORT is not set; audit.event.v1 events stay in kavach.event_outbox", { schema: KAVACH_EVENT_SCHEMA });
    return;
  }
  const t = opts.transport ?? transportFromEnv(env);
  transport = t;
  const intervalMs = Number(env.OUTBOX_RELAY_INTERVAL_MS) > 0 ? Number(env.OUTBOX_RELAY_INTERVAL_MS) : DEFAULT_RELAY_INTERVAL_MS;
  const r = createOutboxRelay({ pool: opts.pool, transport: t, schema: KAVACH_EVENT_SCHEMA, intervalMs, logger: log });
  relay = r;
  stopping = false;
  starting = (async () => {
    for (let attempt = 0; !stopping; attempt++) {
      try {
        await t.ensureTopics([...AUDIT_EVENT_TOPICS]);
        break;
      } catch (e) {
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
        logWarn("event transport ensureTopics failed; retrying", { topics: AUDIT_EVENT_TOPICS, attempt: attempt + 1, delay_ms: delay, error: (e as Error).message });
        await new Promise((res) => setTimeout(res, delay).unref?.());
      }
    }
    if (stopping) return;
    ready = true;
    r.start();
    logInfo("kavach outbox relay started", { schema: KAVACH_EVENT_SCHEMA, interval_ms: intervalMs });
  })().catch((e) => logError("kavach outbox relay start failed", { error: (e as Error).message }));
}

export async function stopOutboxRelay(): Promise<void> {
  stopping = true;
  if (starting) await starting;
  await relay?.stop().catch(() => undefined);
  await transport?.close().catch(() => undefined);
  relay = null;
  transport = null;
  ready = false;
  starting = null;
}
