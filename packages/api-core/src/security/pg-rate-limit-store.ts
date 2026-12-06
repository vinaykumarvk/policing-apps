// PPB-002 (AM-PPB002; P11 security review S4): a PostgreSQL-backed store for @fastify/rate-limit, so a limit counts
// across every replica of a service that shares one database. No new infrastructure: each service uses its own DB.
//
// One counter row per (namespace, route, key): a single atomic statement
//   INSERT … ON CONFLICT (key) DO UPDATE SET hits = <reset-or-increment>, reset_at = … RETURNING hits, ttl
// so concurrent requests on different replicas serialise on the row lock and never lose an increment. Windows use the
// DATABASE clock (clock_timestamp()), so replicas with skewed clocks still agree on one window. Expired rows are deleted
// opportunistically, at most once per cleanup interval per process; a row lives at most window + interval.
// The counter table is UNLOGGED (counters need no crash durability; it avoids WAL for a write on every request).
//
// Same key layout as the plugin's RedisStore: the global limiter uses the plain key (one bucket across routes); a
// route-level limiter (store.child) prefixes "<METHOD><url>-". `shared` selects which limiters use the database; the
// rest keep the plugin's own in-process LocalStore (domain apps share only the sign-off limiters, AM-PPB002). A limiter
// whose route config carries `localStore: true` always stays in process (createApp's /health and /ready: liveness and
// readiness must answer while the database is down, never 503 from the limiter).
//
// Fail closed: a database error refuses the request with 503 AUTH_STATE_UNAVAILABLE (never "allow on error").
import { createHash } from "node:crypto";
import type { FastifyReply } from "fastify";

export const AUTH_STATE_UNAVAILABLE = "AUTH_STATE_UNAVAILABLE";
/** Retry-After (seconds) on 503 AUTH_STATE_UNAVAILABLE. */
export const AUTH_STATE_RETRY_AFTER_S = 5;

/** The shared auth state (deny-list / rate-limit counters) could not be read or written: refuse, never allow. */
export class AuthStateUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = AUTH_STATE_UNAVAILABLE;
  constructor(what: string, cause?: unknown) {
    super(`Authentication state is unavailable (${what}); try again shortly`);
    this.name = "AuthStateUnavailableError";
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

export function isAuthStateUnavailable(err: unknown): boolean {
  const e = err as { statusCode?: number; code?: string } | null;
  return !!e && e.statusCode === 503 && e.code === AUTH_STATE_UNAVAILABLE;
}

/** 503 AUTH_STATE_UNAVAILABLE + Retry-After (error-taxonomy ERR-AUTH_STATE_UNAVAILABLE). */
export function sendAuthStateUnavailable(reply: FastifyReply, message = "Authentication state is unavailable; try again shortly"): FastifyReply {
  return reply
    .code(503)
    .header("Retry-After", String(AUTH_STATE_RETRY_AFTER_S))
    .send({ error: AUTH_STATE_UNAVAILABLE, message, statusCode: 503 });
}

type QueryFn = (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;

export interface PgRateLimitStoreOptions {
  query: QueryFn;
  /** counter table, schema-qualified or not (e.g. "kavach.rate_limit_counter", "ai_signoff_rate_limit") */
  table: string;
  /** key namespace; replicas of one service MUST use the same value (default ""). Tests isolate app instances with it. */
  namespace?: string;
  /** which limiters use the database (receives the merged limiter params); default: all of them. `localStore: true` wins. */
  shared?: (params: Record<string, unknown>) => boolean;
  /** minimum interval between opportunistic deletes of expired rows (default 60 000 ms) */
  cleanupIntervalMs?: number;
  /** called when the cleanup delete fails (the request itself is unaffected) */
  onCleanupError?: (err: unknown) => void;
}

interface IncrResult {
  current: number;
  ttl: number;
}
type IncrCb = (err: Error | null, res: IncrResult | null) => void;
interface StoreLike {
  incr(key: string, cb: IncrCb, timeWindow: number, max: number): void;
  child(routeOptions: Record<string, unknown>): StoreLike;
}

/** The plugin's own in-process store, for the limiters `shared` leaves local (same behaviour as without this store). */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const LocalStore = require("@fastify/rate-limit/store/LocalStore") as new (
  continueExceeding: boolean,
  exponentialBackoff: boolean,
  cache?: number,
) => StoreLike;

const TABLE_RE = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;
/** Longest key stored verbatim; longer keys are stored as a sha256 digest (bounded row size). */
export const RATE_LIMIT_MAX_KEY_LENGTH = 500;

/**
 * A `store` constructor for `app.register(rateLimit, { store })`. The plugin calls `new Store(globalParams)` and
 * `store.child(routeParams)` per route-level limiter.
 */
export function createPgRateLimitStore(opts: PgRateLimitStoreOptions): new (globalParams: Record<string, unknown>) => StoreLike {
  if (!TABLE_RE.test(opts.table)) throw new Error("createPgRateLimitStore: invalid table name");
  const table = opts.table;
  const ns = opts.namespace ?? "";
  const shared = opts.shared ?? (() => true);
  const interval = opts.cleanupIntervalMs ?? 60_000;
  let lastCleanup = 0;

  const sql = `INSERT INTO ${table} AS c (key, hits, reset_at)
       VALUES ($1, 1, clock_timestamp() + $2::double precision * interval '1 millisecond')
     ON CONFLICT (key) DO UPDATE SET
       hits = CASE WHEN c.reset_at <= clock_timestamp() THEN 1 ELSE c.hits + 1 END,
       reset_at = CASE
         WHEN c.reset_at <= clock_timestamp() THEN clock_timestamp() + $2::double precision * interval '1 millisecond'
         WHEN $3::boolean AND c.hits + 1 > $4::integer THEN clock_timestamp() + $2::double precision * interval '1 millisecond'
         ELSE c.reset_at END
     RETURNING hits, GREATEST(0, CEIL(EXTRACT(EPOCH FROM (reset_at - clock_timestamp())) * 1000))::bigint AS ttl_ms`;

  const cleanup = () => {
    const t = Date.now();
    if (t - lastCleanup < interval) return;
    lastCleanup = t;
    opts.query(`DELETE FROM ${table} WHERE reset_at < clock_timestamp()`).catch((err) => opts.onCleanupError?.(err));
  };

  class PgStore implements StoreLike {
    constructor(
      private readonly prefix: string,
      private readonly continueExceeding: boolean,
    ) {}

    incr(key: string, cb: IncrCb, timeWindow: number, max: number): void {
      let full = `${ns}|${this.prefix}${key}`;
      if (full.length > RATE_LIMIT_MAX_KEY_LENGTH) full = `sha256:${createHash("sha256").update(full).digest("hex")}`;
      opts
        .query(sql, [full, Math.max(1, Math.trunc(timeWindow)), this.continueExceeding, max])
        .then((r) => {
          const row = r.rows[0] as { hits: number | string; ttl_ms: number | string };
          cb(null, { current: Number(row.hits), ttl: Number(row.ttl_ms) });
          cleanup();
        })
        .catch((err) => cb(new AuthStateUnavailableError("rate-limit counter", err), null));
    }

    child(routeOptions: Record<string, unknown>): StoreLike {
      return makeStore(routeOptions, routePrefix(routeOptions));
    }
  }

  const routePrefix = (p: Record<string, unknown>) => {
    const info = (p.routeInfo ?? {}) as { method?: unknown; url?: unknown };
    const method = Array.isArray(info.method) ? info.method.join(",") : String(info.method ?? "");
    return `${method}${String(info.url ?? "")}-`;
  };

  // Every store handed to the plugin routes child() back here, so a route-level limiter is selected by its own params
  // even when its parent (the global limiter) stays in process — a bare LocalStore's child() would always be local.
  const makeStore = (params: Record<string, unknown>, prefix: string): StoreLike => {
    if (params.exponentialBackoff === true) throw new Error("createPgRateLimitStore: exponentialBackoff is not supported");
    if (params.localStore === true || !shared(params)) {
      const local = new LocalStore(params.continueExceeding === true, false, typeof params.cache === "number" ? params.cache : undefined);
      return {
        incr: (key, cb, timeWindow, max) => local.incr(key, cb, timeWindow, max),
        child: (routeOptions) => makeStore(routeOptions, routePrefix(routeOptions)),
      };
    }
    return new PgStore(prefix, params.continueExceeding === true);
  };

  // `new Store(globalParams)` must yield the root store: a constructor function that returns an object does exactly that
  return function RateLimitStore(this: unknown, globalParams: Record<string, unknown>) {
    return makeStore(globalParams, "");
  } as unknown as new (globalParams: Record<string, unknown>) => StoreLike;
}
