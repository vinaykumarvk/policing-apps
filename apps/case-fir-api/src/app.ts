// case-fir app (ADR-006 D-P4-2): api-core createApp (GET /health, GET /ready) plus the two internal trigger routes for
// Cloud Scheduler — POST /internal/cctns/poll and POST /internal/outbox/sweep — authenticated only by a Google OIDC
// token for INTERNAL_OIDC_AUDIENCE (same verifier as the api-core Pub/Sub push route; 401 otherwise). case-fir has no
// user API (CF-TOKEN out of scope, D-P4-7) and no browser client, so CORS allows no origin.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { createApp, googleOidcVerifier, logWarn, type AuditLogger, type AuthMiddleware, type PushTokenVerifier } from "@puda/api-core";
import type { Ingestion } from "./ingestion";
import { readiness } from "./health";


/** @fastify/rate-limit per-route opt-out (OIDC machine routes; the plugin's config typing is not in this closure). */
const NO_RATE_LIMIT = { rateLimit: false } as Record<string, unknown>;
export interface CaseFirAppOptions {
  pool: Pool;
  ingestion: Ingestion;
  /** INTERNAL_OIDC_AUDIENCE; null → the internal routes always answer 401 */
  internalAudience: string | null;
  /** default: google-auth-library verifyIdToken (tests inject a stub) */
  verifyToken?: PushTokenVerifier;
  logger?: boolean;
}

/** preHandler: 401 without a valid Google OIDC bearer for the audience. */
export function internalOidcGuard(audience: string | null, verify: PushTokenVerifier) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const auth = request.headers.authorization;
    const m = typeof auth === "string" ? /^Bearer\s+(\S+)\s*$/i.exec(auth) : null;
    if (!m) {
      await reply.code(401).header("WWW-Authenticate", "Bearer").send({ error: { code: "OIDC_TOKEN_MISSING", message: "OIDC bearer token required" } });
      return;
    }
    try {
      if (!audience) throw new Error("no audience configured");
      await verify(m[1], audience);
    } catch {
      await reply.code(401).header("WWW-Authenticate", 'Bearer error="invalid_token"').send({ error: { code: "OIDC_TOKEN_INVALID", message: "OIDC token rejected" } });
    }
  };
}

export async function buildCaseFirApp(o: CaseFirAppOptions): Promise<FastifyInstance> {
  const guard = internalOidcGuard(o.internalAudience, o.verifyToken ?? googleOidcVerifier);
  // No user authentication and no request audit log: the only non-probe routes are the OIDC-guarded internal triggers.
  const authMiddleware = { register: () => undefined } as AuthMiddleware;
  const auditLogger = { register: () => undefined } as unknown as AuditLogger;
  return createApp(
    {
      apiTitle: "Case / FIR API",
      apiDescription: "Case / FIR core service: CCTNS ingestion and the cctns.fir.v1 outbox (ADR-006 Phase 4)",
      authMiddleware,
      auditLogger,
      dbQueryFn: () => o.pool.query("SELECT 1"),
      logWarnFn: logWarn,
      readiness: () => readiness({ pool: o.pool, poller: o.ingestion.poller, relayReady: o.ingestion.relay ? o.ingestion.relayReady : null }),
      allowedOrigins: [],
      compression: false,
      swaggerUi: false,
      domainRoutes: async (app) => {
        app.post("/internal/cctns/poll", { preHandler: guard, config: NO_RATE_LIMIT }, async () => {
          const status = await o.ingestion.pollNow();
          return { connector: "cctns", status };
        });
        app.post("/internal/outbox/sweep", { preHandler: guard, config: NO_RATE_LIMIT }, async (_request, reply) => {
          const r = await o.ingestion.sweepNow();
          if (r === null) return reply.code(503).send({ error: { code: "RELAY_DISABLED", message: "EVENT_TRANSPORT is not set" } });
          return r;
        });
      },
    },
    o.logger ?? true,
  );
}
