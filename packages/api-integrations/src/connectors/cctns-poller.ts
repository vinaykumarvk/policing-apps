// CCTNS cursor poller (LLD FR-009 §4.4, D-9.1, D-9.4, D-9.6, D-9.7; SM-CONNECTOR-CURSOR T-CC-01..10 + STANDBY, A-6).
// ADR-006 P4-02 (D-P4-2): the poller runs inside case-fir and writes to an outbox SINK instead of Kafka. Own loop (not
// createConnectorScheduler): read cursor → fetch page → build + validate one event per change → ONE transaction that
// enqueues the page's events and advances the cursor → afterCommit (the relay's kick). The outbox relay, not the
// poller, talks to Kafka / Pub/Sub. The cursor never moves backwards (SQL guard). Re-scanned changes (D-9.4) are
// enqueued again and de-duplicated by the outbox's UNIQUE (topic, event_key). One poller per database: a session
// advisory lock on a dedicated client (forbidden "two connector instances polling"); the page transaction runs on it.
import type { Pool, PoolClient } from "pg";
import { CctnsHttpError, type CctnsChange, type CctnsChangesPage } from "./cctns-connector";
import { eventKey } from "./cctns-event";
import type { ConnectorItem, ConnectorMode } from "./types";

export const CCTNS_RESCAN_WINDOW_SEQ = 1000n;
export const CCTNS_POLLER_LOCK_KEY = 7_100_009;
export const CCTNS_DEGRADED_INTERVAL_MS = 30_000;
/** retry budget of the poller's calls (LLD §4.4 deps.retry: maxRetries 3 → 4 attempts) */
export const CCTNS_POLL_MAX_RETRIES = 3;

type LogFn = (message: string, fields?: Record<string, unknown>) => void;

export interface CursorPollerConnector {
  readonly mode: ConnectorMode;
  listChanges(after: bigint, limit?: number): Promise<CctnsChangesPage>;
}

/**
 * Where the poller's events go (case-fir: the platform outbox). `prepare` builds and validates one change's event
 * outside the transaction (a throw is a VALIDATION_ERROR: the page is not passed); `enqueue` stores a page's prepared
 * events on the poll transaction's client and returns how many were new (a re-scanned key is not).
 */
export interface CursorPollerSink<T = unknown, D = unknown> {
  /**
   * Optional (ADR-006 D-P5-2): per-change detail fetched BEFORE the page transaction, with the poller's retry budget.
   * A failure is a poll failure: the page is not passed and the cursor stays. The result is handed to `prepare`.
   */
  fetch?(change: CctnsChange): Promise<D>;
  prepare(change: CctnsChange, mode: ConnectorMode, detail?: D): T;
  enqueue(client: Pick<PoolClient, "query">, items: T[]): Promise<number>;
}

const SCHEMA_IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

export interface CursorPollerDeps {
  connector: CursorPollerConnector;
  /** schema holding connector_cursor and connector_dead_letter (case-fir: case_fir) */
  schema: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sink: CursorPollerSink<any>;
  /** called after a page transaction committed new events (the outbox relay's kick) */
  afterCommit?: () => void;
  /** the service's runtime login */
  pool: Pick<Pool, "connect" | "query">;
  deadLetter: { enqueue(item: ConnectorItem, error: string, connectorName: string): Promise<void> };
  /** createRetryHandler({maxRetries:3, baseDelayMs:1000, maxDelayMs:30000, jitterFactor:0.5}) — calculateDelay is used */
  retry: { calculateDelay(attempt: number): number };
  /** poll interval (case-fir: CASE_FIR_POLL_INTERVAL_MS) */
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
  /** STANDBY only: another instance holds the lock, or the cursor row belongs to the other mode (D-9.7) */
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
  if (!SCHEMA_IDENT.test(deps.schema)) throw new Error(`invalid cursor schema ${JSON.stringify(deps.schema)}`);
  const CURSOR = `${deps.schema}.connector_cursor`;
  const DEAD_LETTER = `${deps.schema}.connector_dead_letter`;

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
          deps.log.warn("cctns connector retry", { connector: "cctns", attempt: attempt + 1, delay_ms: Math.round(delay), error_code: codeOf(e, "INTERNAL_ERROR") });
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
    await c.query(`INSERT INTO ${CURSOR} (connector, mode, cursor_value) VALUES ('cctns', $1, '0') ON CONFLICT (connector) DO NOTHING`, [mode]);
    const row = (await c.query(`SELECT mode, cursor_value FROM ${CURSOR} WHERE connector = 'cctns'`)).rows[0] as { mode: string; cursor_value: string };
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

  async function heartbeat(c: Pick<PoolClient, "query">): Promise<void> {
    await c.query(`UPDATE ${CURSOR} SET updated_at = now() WHERE connector = 'cctns'`);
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

    // D-P5-2: per-change detail before the transaction; a failure fails the poll (cursor stays, existing backoff)
    const details: unknown[] = [];
    if (deps.sink.fetch) {
      const fetchDetail = deps.sink.fetch.bind(deps.sink);
      for (const change of page.items) {
        try {
          details.push(await withRetry(() => fetchDetail(change)));
        } catch (e) {
          throw new PollFailure("cctns-changes", String(change.change_seq), codeOf(e, "INTERNAL_ERROR"), [eventKey(change.fir_id, change.record_version)], (e as Error).message);
        }
      }
    }

    state = "PUBLISHING"; // T-CC-02: build + validate every event before anything is written
    const prepared: unknown[] = [];
    for (const [i, change] of page.items.entries()) {
      try {
        prepared.push(deps.sink.fetch ? deps.sink.prepare(change, mode, details[i]) : deps.sink.prepare(change, mode));
      } catch (e) {
        // a builder/feed defect must never reach the outbox; the page is not passed (cursor stays)
        const key = eventKey(change.fir_id, change.record_version);
        const errors = String((e as { errors?: unknown })?.errors ?? (e as Error)?.message ?? e);
        deps.log.error("cctns event failed schema validation", { connector: "cctns", event_key: key, change_seq: change.change_seq, errors });
        throw new PollFailure("cctns-publish", String(page.items[0].change_seq), "VALIDATION_ERROR", [key], errors);
      }
    }

    state = "COMMITTING"; // T-CC-04 + T-CC-05: the page's events and the cursor advance commit together
    const nextAfter = BigInt(page.next_after);
    const floor = nextAfter > (cursor ?? 0n) ? nextAfter : (cursor ?? 0n);
    let inserted = 0;
    await c.query("BEGIN");
    try {
      inserted = await deps.sink.enqueue(c, prepared);
      // never decreases (guard); then auto-resolve connector dead letters below the cursor (D-9.6)
      const upd = await c.query(
        `UPDATE ${CURSOR} SET cursor_value = $1::text, updated_at = now() WHERE connector = 'cctns' AND $1::bigint > cursor_value::bigint`,
        [nextAfter.toString()],
      );
      if ((upd.rowCount ?? 0) === 0) await heartbeat(c); // re-scan-only page: cursor unchanged, connector alive
      await c.query(
        `DELETE FROM ${DEAD_LETTER}
          WHERE connector_name = 'cctns' AND source IN ('cctns-changes','cctns-publish')
            AND external_id ~ '^[0-9]+$' AND external_id::bigint <= $1::bigint`,
        [floor.toString()],
      );
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e; // database problem: runOnce drops the lock and the next tick retries the page
    }
    if (inserted > 0) deps.afterCommit?.();
    if (cursor === null || nextAfter > cursor) cursor = nextAfter;
    const t = now();
    const oldest = page.items.reduce<number | null>((m, i) => {
      const ms = Date.parse(i.changed_at);
      return Number.isNaN(ms) ? m : m === null ? ms : Math.min(m, ms);
    }, null);
    lagSeconds = inserted > 0 && oldest !== null ? Math.max(0, (t.getTime() - oldest) / 1000) : 0;
    lastSuccessAt = t;
    state = "IDLE";
    deps.log.info("METRIC", { metric: "kavach_connector_poll", connector: "cctns", state, items: page.items.length, published: inserted, cursor: cursor.toString(), next_after: nextAfter.toString(), lag_seconds: lagSeconds, duration_ms: Date.now() - t0 });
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
      // T-CC-08 BACKOFF → DEGRADED: record the failure in the dead-letter table; cursor NOT advanced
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
    /** SIGTERM: finish the running cycle (never inside the page transaction), release the lock. */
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
    /** One cycle now (POST /internal/cctns/poll); a no-op while a cycle is running. */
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
