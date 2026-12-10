// ADR-006 D-P3-3: liveness (/health) and readiness (/ready) for every api-core service — createApp and the domain
// APIs register their probes here instead of hand-rolling them.
//
//   GET /health  200 {status:"ok"} (liveness; never touches the database)
//   GET /ready   readiness() composition when given (its httpStatus + body; a throw → 503 {status:"down",
//                reason:"readiness_check_failed"}), else dbQuery(): 200 {status:"ok"} or 503 {status:"degraded",
//                reason:"database_unreachable"}; neither given → 200 {status:"ok"}.
//
// PPB-002 (AM-PPB002): both probes carry `rateLimit.localStore: true`, so they keep an in-process limiter (same limits)
// and never depend on a shared (database-backed) rate-limit store — they must answer while the database is down.
import type { FastifyInstance } from "fastify";

export interface ReadinessResult {
  httpStatus: 200 | 503;
  body: Record<string, unknown>;
}

export interface HealthRouteOptions {
  /** database round-trip for the default /ready check (e.g. () => query("SELECT 1")) */
  dbQuery?: () => Promise<unknown>;
  /** custom readiness composition (LLD FR-004 §4.5); when set it replaces the database check */
  readiness?: () => Promise<ReadinessResult>;
}

/** Route config that keeps a probe on an in-process limiter (PPB-002). */
export const PROBE_RATE_LIMIT_CONFIG = Object.freeze({ rateLimit: Object.freeze({ localStore: true }) });

export function registerHealthRoutes(app: FastifyInstance, opts: HealthRouteOptions = {}): void {
  const { dbQuery, readiness } = opts;
  const probeLimit = { config: { rateLimit: { ...PROBE_RATE_LIMIT_CONFIG.rateLimit } } };

  app.get("/health", probeLimit, async () => ({ status: "ok" }));

  app.get("/ready", probeLimit, async (_request, reply) => {
    if (readiness) {
      try {
        const r = await readiness();
        reply.code(r.httpStatus);
        return r.body;
      } catch {
        reply.code(503);
        return { status: "down", reason: "readiness_check_failed" };
      }
    }
    if (!dbQuery) return { status: "ok" };
    try {
      await dbQuery();
      return { status: "ok" };
    } catch {
      reply.code(503);
      return { status: "degraded", reason: "database_unreachable" };
    }
  });
}
