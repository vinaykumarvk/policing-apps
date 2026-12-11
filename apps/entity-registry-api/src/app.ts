// entity-registry app (ADR-006 D-P5-3): api-core createApp (GET /health, GET /ready), createPlatformTokenAuth for the
// audience entity-registry (Bearer or cookie pp_at_entity-registry; CF-TOKEN), the review API, and the machine routes
// authenticated only by a Google OIDC token for INTERNAL_OIDC_AUDIENCE: POST /internal/outbox/sweep and, with
// EVENT_TRANSPORT=pubsub, POST /internal/pubsub/entity.observed.v1. The registry has no actor directory: the token's
// subject is the actor of every decision.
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
import { OBSERVED_PUSH_PATH, registerObservationPush } from "./consumer";
import { REGISTRY_SERVICE } from "./events";
import { readiness, type ReadinessInput } from "./health";
import { registerRegistryRoutes } from "./routes";

export interface RegistryAppOptions {
  pool: Pool;
  /** INTERNAL_OIDC_AUDIENCE; null → the internal routes always answer 401 */
  internalAudience: string | null;
  /** one relay sweep now; null when the relay is disabled */
  sweep: () => Promise<SweepResult | null>;
  /** EVENT_TRANSPORT=pubsub: the consumer behind the push route (null → no push route) */
  pushConsumer: EventConsumer | null;
  /** kicks the relay after a committed decision */
  afterCommit?: () => void;
  readiness: Omit<ReadinessInput, "pool">;
  /** default platformJwksFromEnv() */
  jwks?: JwksResolver | null;
  /** default google-auth-library verifyIdToken (tests inject a stub) */
  verifyToken?: PushTokenVerifier;
  logger?: boolean;
}

export async function buildRegistryApp(o: RegistryAppOptions): Promise<FastifyInstance> {
  const verify = o.verifyToken ?? googleOidcVerifier;
  const publicRoutes = ["/health", "/ready", OUTBOX_SWEEP_PATH, ...(o.pushConsumer ? [OBSERVED_PUSH_PATH] : [])];
  const auth = createPlatformTokenAuth({
    audience: REGISTRY_SERVICE,
    jwks: o.jwks !== undefined ? o.jwks : platformJwksFromEnv(),
    queryFn: (text: string, params?: unknown[]) => o.pool.query(text, params as unknown[]),
    publicRoutes,
    // no actor directory in the registry: the verified token is the identity
    upsertActor: async () => ({}),
  });
  // Decisions are audited as audit.event.v1 in their own transaction (events.ts writeAudit), not per request.
  const auditLogger = { register: () => undefined } as unknown as AuditLogger;
  return createApp(
    {
      apiTitle: "Entity Registry API",
      apiDescription: "Person & Entity Registry: officer-reviewed candidates and reversible merges (ADR-006 Phase 5)",
      authMiddleware: auth,
      auditLogger,
      dbQueryFn: () => o.pool.query("SELECT 1"),
      logWarnFn: logWarn,
      readiness: () => readiness({ pool: o.pool, ...o.readiness }),
      compression: false,
      swaggerUi: false,
      domainRoutes: async (app) => {
        registerOutboxSweepRoute(app, { audience: o.internalAudience, verifyToken: verify, sweep: o.sweep });
        // Mounted only with EVENT_TRANSPORT=pubsub; otherwise the path is not public and the token hook answers 401.
        if (o.pushConsumer) {
          if (!o.internalAudience) throw new Error("FATAL: INTERNAL_OIDC_AUDIENCE is required when EVENT_TRANSPORT=pubsub");
          registerObservationPush(app, o.pushConsumer, o.internalAudience, verify);
        }
        registerRegistryRoutes(app, { pool: o.pool, afterCommit: o.afterCommit });
      },
    },
    o.logger ?? true,
  );
}
