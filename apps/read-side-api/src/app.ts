// read-side app (ADR-006 D-P5-4): api-core createApp (GET /health, GET /ready), createPlatformTokenAuth for the audience
// read-models (Bearer or cookie pp_at_read-models; CF-TOKEN), the Case360 and Search routes, and the machine routes
// authenticated only by a Google OIDC token for INTERNAL_OIDC_AUDIENCE: POST /internal/outbox/sweep and, with
// EVENT_TRANSPORT=pubsub, POST /internal/pubsub/<topic> for the five consumed topics. The read side has no actor
// directory: the token's subject is the actor of every audited read.
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  createApp,
  createPlatformTokenAuth,
  googleOidcVerifier,
  logWarn,
  platformJwksFromEnv,
  registerOutboxSweepRoute,
  OUTBOX_SWEEP_PATH,
  type AuditLogger,
  type EventConsumer,
  type PushTokenVerifier,
  type SweepResult,
} from "@puda/api-core";
import type { JwksResolver } from "@policing-platform/authz";
import { PUSH_PATHS, registerReadSidePush } from "./consumer";
import { READ_MODELS_SERVICE } from "./events";
import { readiness, type ReadinessInput } from "./health";
import { registerReadSideRoutes } from "./routes";

export interface ReadSideAppOptions {
  pool: Pool;
  /** INTERNAL_OIDC_AUDIENCE; null → the internal routes always answer 401 */
  internalAudience: string | null;
  /** one relay sweep now; null when the relay is disabled */
  sweep: () => Promise<SweepResult | null>;
  /** EVENT_TRANSPORT=pubsub: the consumers behind the push routes (null → no push routes) */
  pushConsumers: ReadonlyMap<string, EventConsumer> | null;
  /** kicks the relay after an audited read */
  afterAudit?: () => void;
  readiness: Omit<ReadinessInput, "pool">;
  /** default platformJwksFromEnv() */
  jwks?: JwksResolver | null;
  /** default google-auth-library verifyIdToken (tests inject a stub) */
  verifyToken?: PushTokenVerifier;
  logger?: boolean;
}

export async function buildReadSideApp(o: ReadSideAppOptions): Promise<FastifyInstance> {
  const verify = o.verifyToken ?? googleOidcVerifier;
  const publicRoutes = ["/health", "/ready", OUTBOX_SWEEP_PATH, ...(o.pushConsumers ? PUSH_PATHS : [])];
  const auth = createPlatformTokenAuth({
    audience: READ_MODELS_SERVICE,
    jwks: o.jwks !== undefined ? o.jwks : platformJwksFromEnv(),
    queryFn: (text: string, params?: unknown[]) => o.pool.query(text, params as unknown[]),
    publicRoutes,
    // no actor directory on the read side: the verified token is the identity
    upsertActor: async () => ({}),
  });
  // Reads are audited as audit.event.v1 by the routes themselves (events.ts writeReadAudit), not per request.
  const auditLogger = { register: () => undefined } as unknown as AuditLogger;
  return createApp(
    {
      apiTitle: "Read Side API",
      apiDescription: "Case360 v2 and scope-filtered Search built from platform events (ADR-006 Phase 5)",
      authMiddleware: auth,
      auditLogger,
      dbQueryFn: () => o.pool.query("SELECT 1"),
      logWarnFn: logWarn,
      readiness: () => readiness({ pool: o.pool, ...o.readiness }),
      compression: false,
      swaggerUi: false,
      domainRoutes: async (app) => {
        // POST /internal/outbox/sweep (Cloud Scheduler; OIDC only)
        registerOutboxSweepRoute(app, { audience: o.internalAudience, verifyToken: verify, sweep: o.sweep });
        // Mounted only with EVENT_TRANSPORT=pubsub; otherwise the paths are not public and the token hook answers 401.
        if (o.pushConsumers) {
          if (!o.internalAudience) throw new Error("FATAL: INTERNAL_OIDC_AUDIENCE is required when EVENT_TRANSPORT=pubsub");
          registerReadSidePush(app, o.pushConsumers, o.internalAudience, verify);
        }
        registerReadSideRoutes(app, { pool: o.pool, afterAudit: o.afterAudit });
      },
    },
    o.logger ?? true,
  );
}
