import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { QueryFn } from "../types";

export interface IdempotencyMiddlewareConfig {
  queryFn: QueryFn;
  ttlMs?: number;
  headerName?: string;
  methods?: string[];
  /**
   * How long a request whose key is already being handled waits for that first request to finish before it is
   * answered 409 CONFLICT (AM-FLAKY-TC044). Default 10 s.
   */
  inFlightWaitMs?: number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_HEADER = "idempotency-key";
const DEFAULT_METHODS = ["POST", "PUT", "PATCH"];
const DEFAULT_IN_FLIGHT_WAIT_MS = 10_000;

const SELECT_CACHED =
  "SELECT response_status, response_body FROM idempotency_cache WHERE idempotency_key = $1 AND expires_at > NOW()";

/**
 * Idempotency-key replay (shared/005_idempotency_cache.sql; LLD FR-001 FX-22).
 *
 * Race fix (AM-FLAKY-TC044): the key is RESERVED before the request is handled and stays reserved until its 2xx
 * response has been stored, so a replay can never miss it:
 *   1. onRequest — a key reserved by an in-flight request in this process makes the replay WAIT for that request
 *      (bounded by inFlightWaitMs; still in progress afterwards → 409 CONFLICT, the existing contract code). Then the
 *      cache is read: a hit is replayed (x-idempotent-replayed: true); a miss reserves the key for this request.
 *   2. onSend — a 2xx response's INSERT (ON CONFLICT DO NOTHING) is started; it is not awaited there, so handlers that
 *      call reply.send() without returning the reply keep working (a slow onSend would race them).
 *   3. onResponse / onRequestAbort — once that INSERT has finished the reservation is released; waiters then re-read
 *      the cache. A replay issued right after the first response therefore waits for the row instead of missing it.
 * Non-2xx responses are never cached; a waiting retry then runs the handler itself. The reservation is per process;
 * across instances the INSERT's ON CONFLICT keeps the first stored response authoritative.
 */
export function createIdempotencyMiddleware(config: IdempotencyMiddlewareConfig) {
  const {
    queryFn,
    ttlMs = DEFAULT_TTL_MS,
    headerName = DEFAULT_HEADER,
    methods = DEFAULT_METHODS,
    inFlightWaitMs = DEFAULT_IN_FLIGHT_WAIT_MS,
  } = config;

  /** key → settles when the request holding the reservation has stored (or abandoned) its response. */
  const inFlight = new Map<string, { done: Promise<void>; release: () => void }>();

  function reserve(key: string): void {
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    inFlight.set(key, { done, release });
  }

  async function releaseKey(request: FastifyRequest): Promise<void> {
    const key = (request as any)._idempotencyKey as string | undefined;
    if (!key || (request as any)._idempotencyReleased) return;
    (request as any)._idempotencyReleased = true;
    const store = (request as any)._idempotencyStore as Promise<void> | undefined;
    if (store) await store;
    const entry = inFlight.get(key);
    if (entry) {
      inFlight.delete(key);
      entry.release();
    }
  }

  /** Waits until no request in this process holds `key`; false when it is still held after inFlightWaitMs. */
  async function waitForInFlight(key: string): Promise<boolean> {
    const deadline = Date.now() + inFlightWaitMs;
    for (let entry = inFlight.get(key); entry; entry = inFlight.get(key)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      let timer: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        entry.done.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (timedOut) return false;
    }
    return true;
  }

  function sendInProgress(reply: FastifyReply): void {
    reply.code(409).send({
      error: "CONFLICT",
      message: "A request with this idempotency key is still in progress",
      statusCode: 409,
    });
  }

  /** true when the cached response was replayed. A lookup failure proceeds with the request. */
  async function replayCached(request: FastifyRequest, reply: FastifyReply, key: string): Promise<boolean> {
    try {
      const cached = await queryFn(SELECT_CACHED, [key]);
      if (cached.rows.length > 0) {
        const { response_status, response_body } = cached.rows[0];
        reply.code(response_status).header("x-idempotent-replayed", "true").send(response_body);
        return true;
      }
    } catch (err) {
      request.log.warn({ error: (err as Error).message }, "IDEMPOTENCY_CACHE_LOOKUP_FAILED");
    }
    return false;
  }

  function register(app: FastifyInstance): void {
    // Cleanup expired entries periodically (every 60 min)
    const cleanupInterval = setInterval(async () => {
      try {
        await queryFn("DELETE FROM idempotency_cache WHERE expires_at < NOW()");
      } catch {
        // best-effort cleanup
      }
    }, 60 * 60 * 1000);
    cleanupInterval.unref();

    app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
      if (!methods.includes(request.method)) return;

      const key = request.headers[headerName] as string | undefined;
      if (!key) return; // no idempotency key — proceed normally

      if (key.length > 255) {
        reply.code(400).send({
          error: "IDEMPOTENCY_KEY_TOO_LONG",
          message: "Idempotency key must be 255 characters or fewer",
        });
        return;
      }

      // A request with the same key is being handled (or its response is being stored): wait for it.
      if (!(await waitForInFlight(key))) return sendInProgress(reply);
      if (await replayCached(request, reply, key)) return;

      // Another request may have reserved the key while the lookup ran: wait for it, then look again.
      if (inFlight.has(key)) {
        if (!(await waitForInFlight(key))) return sendInProgress(reply);
        if (await replayCached(request, reply, key)) return;
      }

      // Reserve the key for this request (released in onResponse / onRequestAbort after the store finished).
      reserve(key);
      (request as any)._idempotencyKey = key;
    });

    app.addHook("onSend", async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
      const key = (request as any)._idempotencyKey as string | undefined;
      if (!key || (request as any)._idempotencyStore) return payload;
      if (reply.statusCode < 200 || reply.statusCode >= 300) return payload;

      let body: unknown = null;
      try {
        body = typeof payload === "string" ? JSON.parse(payload) : payload ?? null;
      } catch {
        body = null;
      }
      const statusCode = reply.statusCode;
      const expiresAt = new Date(Date.now() + ttlMs).toISOString();
      // ON CONFLICT: another instance stored the same key first — its response stays authoritative
      (request as any)._idempotencyStore = queryFn(
        `INSERT INTO idempotency_cache (idempotency_key, response_status, response_body, expires_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (idempotency_key) DO NOTHING`,
        [key, statusCode, body, expiresAt]
      ).then(
        () => undefined,
        (err: unknown) => {
          request.log.warn({ error: (err as Error).message }, "IDEMPOTENCY_CACHE_STORE_FAILED");
        }
      );
      return payload;
    });

    app.addHook("onResponse", async (request: FastifyRequest) => {
      await releaseKey(request);
    });

    app.addHook("onRequestAbort", async (request: FastifyRequest) => {
      await releaseKey(request);
    });
  }

  return { register };
}

export type IdempotencyMiddleware = ReturnType<typeof createIdempotencyMiddleware>;
