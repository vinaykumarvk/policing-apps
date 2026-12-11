// ADR-006 D-P4-2 / D-P4-4: internal trigger routes for Cloud Scheduler (POST /internal/outbox/sweep). Authenticated only
// by a Google OIDC bearer for INTERNAL_OIDC_AUDIENCE — the same verifier as the Pub/Sub push route — and never by a
// user token (the service's user-token hook must list the path as public). 401 without a valid bearer; 503
// RELAY_DISABLED when EVENT_TRANSPORT is unset.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SweepResult } from "./outbox";
import { googleOidcVerifier, type PushTokenVerifier } from "./pubsub-push";

export const OUTBOX_SWEEP_PATH = "/internal/outbox/sweep" as const;

/** preHandler: 401 without a valid Google OIDC bearer for `audience` (null audience → always 401). */
export function internalOidcGuard(audience: string | null, verify: PushTokenVerifier = googleOidcVerifier) {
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

export interface OutboxSweepRouteOptions {
  /** default OUTBOX_SWEEP_PATH */
  path?: string;
  /** INTERNAL_OIDC_AUDIENCE (null / empty → the route always answers 401) */
  audience: string | null | undefined;
  verifyToken?: PushTokenVerifier;
  /** one relay sweep now; null when the relay is disabled */
  sweep: () => Promise<SweepResult | null>;
}

/** Mounts POST <path> (default /internal/outbox/sweep): OIDC guard, then one relay sweep ({published, failed}). */
export function registerOutboxSweepRoute(app: FastifyInstance, o: OutboxSweepRouteOptions): void {
  const audience = (o.audience ?? "").trim() || null;
  const guard = internalOidcGuard(audience, o.verifyToken ?? googleOidcVerifier);
  app.post(o.path ?? OUTBOX_SWEEP_PATH, { preHandler: guard, config: { rateLimit: false } }, async (_request, reply) => {
    const r = await o.sweep();
    if (r === null) return reply.code(503).send({ error: { code: "RELAY_DISABLED", message: "EVENT_TRANSPORT is not set" } });
    return r;
  });
}
