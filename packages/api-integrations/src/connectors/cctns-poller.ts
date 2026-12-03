// CCTNS cursor poller (LLD FR-009 §4.4, D-9.1, D-9.4, D-9.6, D-9.7; SM-CONNECTOR-CURSOR T-CC-01..10 + STANDBY, A-6).
// Own loop (not createConnectorScheduler): read cursor → fetch page → publish (acks=all) → advance cursor. The cursor
// only moves after Kafka acknowledged every event of the page and never moves backwards (SQL guard). One poller per
// kavach DB: a session advisory lock on a dedicated client (forbidden "two connector instances polling").
import type { Pool, PoolClient } from "pg";
import type { Producer } from "kafkajs";
import { CctnsHttpError, type CctnsChange, type CctnsChangesPage } from "./cctns-connector";
import { FIR_EVENT_HEADERS, FIR_TOPIC, buildFirEvent, eventKey, validateFirEvent, type FirEventV1 } from "./cctns-event";
import type { ConnectorItem, ConnectorMode } from "./types";

export const CCTNS_RESCAN_WINDOW_SEQ = 1000n;
export const CCTNS_POLLER_LOCK_KEY = 7_100_009;
export const CCTNS_LRU_CAPACITY = 20_000;
export const CCTNS_DEGRADED_INTERVAL_MS = 30_000;
/** retry budget of the poller's calls (LLD §4.4 deps.retry: maxRetries 3 → 4 attempts) */
export const CCTNS_POLL_MAX_RETRIES = 3;

type LogFn = (message: string, fields?: Record<string, unknown>) => void;

export interface CursorPollerConnector {
  readonly mode: ConnectorMode;
  listChanges(after: bigint, limit?: number): Promise<CctnsChangesPage>;
}

export interface CursorPollerDeps {
  connector: CursorPollerConnector;
  /** kafkajs, created by kafka.ts createIdempotentProducer() */
  producer: Pick<Producer, "send">;
  /** KAVACH_DATABASE_URL (runtime login) */
  pool: Pick<Pool, "connect" | "query">;
  deadLetter: { enqueue(item: ConnectorItem, error: string, connectorName: string): Promise<void> };
  /** createRetryHandler({maxRetries:3, baseDelayMs:1000, maxDelayMs:30000, jitterFactor:0.5}) — calculateDelay is used */
  retry: { calculateDelay(attempt: number): number };
  /** CCTNS_POLL_INTERVAL_MS, default 5000 */
  intervalMs: number;
  log: { info: LogFn; warn: LogFn; error: LogFn };
  now?: () => Date;
  /** tests inject a fake */
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  pageLimit?: number;
}

export type PollerState = "IDLE" | "POLLING" | "PUBLISHING" | "COMMITTING" | "BACKOFF" | "DEGRADED" | "STANDBY";

export interface PollerStatus {
  state: PollerState;
  cursor: string | null;
  lastSuccessAt: string | null;
  lagSeconds: number | null;
  lastErrorCode: string | null;
  /** STANDBY only: another worker holds the lock, or the cursor row belongs to the other mode (D-9.7) */
  standbyReason?: "lock" | "mode" | null;
  mode: ConnectorMode;
}

class PollFailure extends Error {
  constructor(
    public source: "cctns-changes" | "cctns-publish",
    public externalId: string,
    public errorCode: string,
    public keys: string[],
    message: string,
  ) {
    super(message);
  }
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function codeOf(e: unknown, fallback: string): string {
  if (e instanceof CctnsHttpError) return e.code;
  return fallback;
}

export function createCursorPoller(deps: CursorPollerDeps) {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;
  const maxRetries = deps.maxRetries ?? CCTNS_POLL_MAX_RETRIES;
  const pageLimit = deps.pageLimit ?? 500;
  const mode = deps.connector.mode;

  let state: PollerState = "STANDBY";
  let standbyReason: "lock" | "mode" | null = "lock";
  let cursor: bigint | null = null;
  let lastSuccessAt: Date | null = null;
  let lagSeconds: number | null = null;
  let lastErrorCode: string | null = null;
  let degraded = false;

  let lockClient: PoolClient | null = null;
  let lockLost = false;
  let running = false;
  let stopping = false;
  let started = false;
  let timer: NodeJS.Timeout | null = null;
  let current: Promise<void> | null = null;
  /** event key → change_seq of keys published in the re-scan window (D-9.4 step 2) */
  const lru = new Map<string, bigint>();

  async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let last: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn();
      } catch (e) {
        last = e;
        if (attempt < maxRetries) {
          if (attempt === 0) state = "BACKOFF"; // T-CC-06
          let delay = deps.retry.calculateDelay(attempt);
          const ra = e instanceof CctnsHttpError ? e.retryAfterS : undefined;
          if (ra !== undefined) delay = Math.max(delay, ra * 1000);
          deps.log.warn("cctns connector retry", { connector: "cctns", attempt: attempt + 1, delay_ms: Math.round(delay), error_code: codeOf(e, "KAFKA_UNAVAILABLE") });
          await sleep(delay); // T-CC-07 BACKOFF → retry
        }
      }
    }
    throw last;
  }

  async function releaseLock(): Promise<void> {
    const c = lockClient;
    lockClient = null;
    if (!c) return;
    try {
      if (!lockLost) await c.query("SELECT pg_advisory_unlock($1)", [CCTNS_POLLER_LOCK_KEY]);
    } catch {
      // connection already gone: the server released the session lock
    } finally {
      c.release(lockLost ? true : undefined);
    }
  }

  /** Start steps 1-2: lock, cursor row, mode check. true → this instance polls. */
  async function acquire(): Promise<boolean> {
    if (lockClient && !lockLost) return true;
    if (lockClient && lockLost) await releaseLock();
    lockLost = false;
    const c = await deps.pool.connect();
    c.on?.("error", () => {
      lockLost = true; // session lock is gone with the connection
    });
    let ok = false;
    try {
      ok = (await c.query("SELECT pg_try_advisory_lock($1) AS ok", [CCTNS_POLLER_LOCK_KEY])).rows[0]?.ok === true;
    } catch (e) {
      c.release(true);
      throw e;
    }
    if (!ok) {
      c.release();
      state = "STANDBY";
      standbyReason = "lock";
      return false;
    }
    lockClient = c;
    await c.query("INSERT INTO kavach.connector_cursor (connector, mode, cursor_value) VALUES ('cctns', $1, '0') ON CONFLICT (connector) DO NOTHING", [mode]);
    const row = (await c.query("SELECT mode, cursor_value FROM kavach.connector_cursor WHERE connector = 'cctns'")).rows[0] as { mode: string; cursor_value: string };
    if (row.mode !== mode) {
      // D-9.7: cursor values of two CCTNS systems are not comparable; wait for reset-connector-cursor.ts (which needs
      // the lock, so it is released here and re-checked every interval)
      state = "STANDBY";
      standbyReason = "mode";
      lastErrorCode = "CONNECTOR_MODE_MISMATCH";
      deps.log.error("CONNECTOR_MODE_MISMATCH", { connector: "cctns", cursor_mode: row.mode, configured_mode: mode });
      await releaseLock();
      return false;
    }
    cursor = BigInt(row.cursor_value);
    if (lastErrorCode === "CONNECTOR_MODE_MISMATCH") lastErrorCode = null;
    standbyReason = null;
    state = "IDLE";
    deps.log.info("cctns connector active", { connector: "cctns", mode, cursor: cursor.toString() });
    return true;
  }

  function trackKey(key: string, seq: bigint): void {
    lru.delete(key);
    lru.set(key, seq);
  }

  function evict(nextAfter: bigint): void {
    const floor = nextAfter - CCTNS_RESCAN_WINDOW_SEQ;
    for (const [k, s] of lru) if (s < floor) lru.delete(k);
    while (lru.size > CCTNS_LRU_CAPACITY) {
      const oldest = lru.keys().next().value;
      if (oldest === undefined) break;
      lru.delete(oldest);
    }
  }

  async function heartbeat(c: PoolClient): Promise<void> {
    await c.query("UPDATE kavach.connector_cursor SET updated_at = now() WHERE connector = 'cctns'");
  }

  /** One page: T-CC-01 → T-CC-02 → T-CC-04 → T-CC-05. Returns has_more. */
  async function onePage(after: bigint, c: PoolClient): Promise<boolean> {
    const t0 = Date.now();
    state = "POLLING"; // T-CC-01
    let page: CctnsChangesPage;
    try {
      page = await withRetry(() => deps.connector.listChanges(after, pageLimit));
    } catch (e) {
      throw new PollFailure("cctns-changes", String(after + 1n), codeOf(e, "INTERNAL_ERROR"), [], (e as Error).message);
    }
    if (page.items.length === 0 && !page.has_more) {
      await heartbeat(c); // T-CC-03
      lastSuccessAt = now();
      lagSeconds = 0;
      state = "IDLE";
      deps.log.info("METRIC", { metric: "kavach_connector_poll", connector: "cctns", state, items: 0, published: 0, cursor: cursor?.toString() ?? null, next_after: String(page.next_after), lag_seconds: 0, duration_ms: Date.now() - t0 });
      return false;
    }

    state = "PUBLISHING"; // T-CC-02
    const fresh: Array<{ change: CctnsChange; event: FirEventV1 }> = [];
    const producedAt = now();
    for (const change of page.items) {
      const key = eventKey(change.fir_id, change.record_version);
      if (lru.has(key)) continue; // re-scanned key already published (D-9.4)
      const v = validateFirEvent(buildFirEvent(change, mode, producedAt));
      if (!v.ok) {
        // a builder/feed defect must never reach the topic; the page is not passed (cursor stays)
        deps.log.error("cctns event failed schema validation", { connector: "cctns", event_key: key, change_seq: change.change_seq, errors: v.errors });
        throw new PollFailure("cctns-publish", String(page.items[0].change_seq), "VALIDATION_ERROR", [key], v.errors);
      }
      fresh.push({ change, event: v.event });
    }
    if (fresh.length > 0) {
      try {
        // kafkajs resolves only after every message is acknowledged by all in-sync replicas (acks: -1)
        await withRetry(() =>
          deps.producer.send({
            topic: FIR_TOPIC,
            acks: -1,
            messages: fresh.map(({ event }) => ({ key: event.event_key, value: JSON.stringify(event), headers: { ...FIR_EVENT_HEADERS } })),
          }),
        );
      } catch (e) {
        throw new PollFailure("cctns-publish", String(page.items[0].change_seq), "KAFKA_UNAVAILABLE", fresh.map((f) => f.event.event_key), (e as Error).message);
      }
    }

    state = "COMMITTING"; // T-CC-04
    const nextAfter = BigInt(page.next_after);
    for (const { change, event } of fresh) trackKey(event.event_key, BigInt(change.change_seq));
    evict(nextAfter > (cursor ?? 0n) ? nextAfter : (cursor ?? 0n));

    // T-CC-05: never decreases (guard); then auto-resolve connector dead letters below the cursor (D-9.6)
    const upd = await c.query(
      "UPDATE kavach.connector_cursor SET cursor_value = $1::text, updated_at = now() WHERE connector = 'cctns' AND $1::bigint > cursor_value::bigint",
      [nextAfter.toString()],
    );
    if ((upd.rowCount ?? 0) === 0) await heartbeat(c); // re-scan-only page: cursor unchanged, connector alive
    await c.query(
      `DELETE FROM connector_dead_letter
        WHERE connector_name = 'cctns' AND source IN ('cctns-changes','cctns-publish')
          AND external_id ~ '^[0-9]+$' AND external_id::bigint <= $1::bigint`,
      [(nextAfter > (cursor ?? 0n) ? nextAfter : (cursor ?? 0n)).toString()],
    );
    if (cursor === null || nextAfter > cursor) cursor = nextAfter;
    const t = now();
    const oldest = page.items.reduce<number | null>((m, i) => {
      const ms = Date.parse(i.changed_at);
      return Number.isNaN(ms) ? m : m === null ? ms : Math.min(m, ms);
    }, null);
    lagSeconds = fresh.length > 0 && oldest !== null ? Math.max(0, (t.getTime() - oldest) / 1000) : 0;
    lastSuccessAt = t;
    state = "IDLE";
    deps.log.info("METRIC", { metric: "kavach_connector_poll", connector: "cctns", state, items: page.items.length, published: fresh.length, cursor: cursor.toString(), next_after: nextAfter.toString(), lag_seconds: lagSeconds, duration_ms: Date.now() - t0 });
    return page.has_more;
  }

  async function runOnce(): Promise<void> {
    if (stopping) return;
    if (!(await acquire())) return;
    const c = lockClient as PoolClient;
    const start = cursor ?? 0n;
    let after = start > CCTNS_RESCAN_WINDOW_SEQ ? start - CCTNS_RESCAN_WINDOW_SEQ : 0n;
    try {
      for (;;) {
        const more = await onePage(after, c);
        if (!more || stopping) break;
        after = cursor ?? after; // no re-scan inside the same cycle
      }
      if (degraded) deps.log.info("cctns connector recovered", { connector: "cctns", cursor: cursor?.toString() ?? null });
      degraded = false;
      lastErrorCode = null;
    } catch (e) {
      if (!(e instanceof PollFailure)) {
        // DB problem on the lock client (or similar): drop the lock, retry next tick
        lockLost = true;
        await releaseLock();
        state = "STANDBY";
        standbyReason = "lock";
        lastErrorCode = "INTERNAL_ERROR";
        deps.log.error("cctns connector cycle failed", { connector: "cctns", error: (e as Error).message });
        return;
      }
      // T-CC-08 BACKOFF → DEGRADED: record the failure in the shared dead-letter table; cursor NOT advanced
      state = "DEGRADED";
      degraded = true;
      lastErrorCode = e.errorCode;
      try {
        await deps.deadLetter.enqueue(
          {
            externalId: e.externalId,
            source: e.source,
            contentType: "application/json",
            rawData: { after: after.toString(), keys: e.keys, error_code: e.errorCode },
            fetchedAt: now(),
          },
          `${e.errorCode}: ${e.message}`.slice(0, 2000),
          "cctns",
        );
      } catch (dlErr) {
        deps.log.error("connector dead-letter write failed", { connector: "cctns", error: (dlErr as Error).message });
      }
      deps.log.error("CONNECTOR_DEAD_LETTERED", { connector: "cctns", after: after.toString(), error_code: e.errorCode });
      deps.log.info("METRIC", { metric: "kavach_connector_dead_letter_total", connector: "cctns", error_code: e.errorCode });
    }
  }

  function schedule(ms: number): void {
    if (stopping) return;
    timer = setTimeout(tick, ms);
  }

  function tick(): void {
    timer = null;
    if (stopping) return;
    if (running) return schedule(deps.intervalMs); // never overlapping
    running = true;
    current = runOnce()
      .catch((e) => {
        deps.log.error("cctns connector tick failed", { connector: "cctns", error: (e as Error).message });
      })
      .finally(() => {
        running = false;
        current = null;
        schedule(state === "DEGRADED" ? Math.max(deps.intervalMs, CCTNS_DEGRADED_INTERVAL_MS) : deps.intervalMs); // T-CC-09
      });
  }

  return {
    async start(): Promise<void> {
      if (started) return;
      started = true;
      stopping = false;
      tick();
    },
    /** SIGTERM: finish the running cycle (never between send and cursor update), release the lock. */
    async stop(): Promise<void> {
      stopping = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (current) await current.catch(() => undefined);
      await releaseLock();
      state = "STANDBY";
      standbyReason = "lock";
      started = false;
    },
    async runOnce(): Promise<void> {
      if (running) return;
      running = true;
      try {
        await runOnce();
      } finally {
        running = false;
      }
    },
    status(): PollerStatus {
      return {
        state,
        cursor: cursor === null ? null : cursor.toString(),
        lastSuccessAt: lastSuccessAt ? lastSuccessAt.toISOString() : null,
        lagSeconds,
        lastErrorCode,
        standbyReason: state === "STANDBY" ? standbyReason : null,
        mode,
      };
    },
  };
}

export type CursorPoller = ReturnType<typeof createCursorPoller>;
