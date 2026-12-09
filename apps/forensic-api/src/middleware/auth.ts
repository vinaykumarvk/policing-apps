import { AsyncLocalStorage } from "node:async_hooks";
import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createPlatformTokenAuth, platformJwksFromEnv, usernameMappedUpsertActor } from "@puda/api-core";
import { query } from "../db";

export type { AuthPayload } from "@puda/api-core";

/** Public paths: health probes only. Every other route needs a platform access token (ADR-006 D-P1-1). */
export const PUBLIC_ROUTES = ["/health", "/ready"];

/**
 * ADR-006 P1-05: forensic accepts only platform access tokens (at+jwt, aud "forensic") from the pp_at_forensic cookie
 * or Authorization: Bearer. Sessions, refresh, logout and step-up verification live in platform-api.
 */
export function registerAuthMiddleware(app: FastifyInstance): void {
  createPlatformTokenAuth({
    audience: "forensic",
    jwks: platformJwksFromEnv(),
    queryFn: query,
    publicRoutes: PUBLIC_ROUTES,
    // D-P1-8: the token's preferred_username resolves to the existing local actor (its user_id); else a new actor.
    upsertActor: usernameMappedUpsertActor,
  }).register(app);
}

// ── Step-up (ADR-006 D-P1-5) ──
// platform-api sets reverified_at on the session after a TOTP re-verification; tokens minted within 15 minutes of it
// carry stepup_at (request.authUser.stepupAt, epoch seconds). Privileged operations need a step-up no older than that.

/** A step-up older than this no longer authorises a privileged operation. */
export const STEPUP_VALIDITY_SECONDS = 15 * 60;
/** Tolerance for a stepup_at slightly ahead of this host's clock (matches the token verifier). */
const STEPUP_FUTURE_TOLERANCE_SECONDS = 30;

/** True when `stepupAt` (epoch seconds) is present and within STEPUP_VALIDITY_SECONDS of `now`. */
export function isStepUpFresh(stepupAt: number | undefined | null, now: Date = new Date()): boolean {
  if (typeof stepupAt !== "number" || !Number.isFinite(stepupAt)) return false;
  const age = now.getTime() / 1000 - stepupAt;
  return age >= -STEPUP_FUTURE_TOLERANCE_SECONDS && age <= STEPUP_VALIDITY_SECONDS;
}

/** Whether the caller's platform token carries a fresh step-up claim. */
export function requireStepUp(authUser: { stepupAt?: number } | undefined, now: Date = new Date()): { valid: boolean } {
  return { valid: isStepUpFresh(authUser?.stepupAt, now) };
}

/** 403 {error: {code: STEP_UP_REQUIRED, message, action}} (D-P1-5; same error shape as the token refusals). */
export function sendStepUpRequired(reply: FastifyReply, action: string): FastifyReply {
  return reply.code(403).send({
    error: { code: "STEP_UP_REQUIRED", message: "This operation requires a recent authenticator re-verification", action },
  });
}

/** The verified step-up of the request in progress, for code that runs below the route (the publish handler). */
export interface StepUpContext {
  stepupAt?: number;
  sid?: string;
}
const stepUpStore = new AsyncLocalStorage<StepUpContext>();

/** Step-up claim of the current request; empty outside a request (schedulers, workers). */
export function currentStepUp(): StepUpContext {
  return stepUpStore.getStore() ?? {};
}

/**
 * Route patterns that require a step-up before execution.
 * Matches: DELETE evidence, admin endpoints, redaction-profile deletion, data-lifecycle actions.
 */
const MFA_REQUIRED_PATTERNS: Array<{ method: string; pattern: RegExp; actionType: string }> = [
  { method: "DELETE", pattern: /^\/api\/v1\/evidence\//, actionType: "evidence_delete" },
  // Report PUBLISH is checked inside the publish transaction (routes/report.routes.ts publishWithStepUp).
  { method: "POST", pattern: /^\/api\/v1\/admin\//, actionType: "admin_action" },
  { method: "PUT", pattern: /^\/api\/v1\/admin\//, actionType: "admin_action" },
  { method: "PATCH", pattern: /^\/api\/v1\/admin\//, actionType: "admin_action" },
  { method: "DELETE", pattern: /^\/api\/v1\/admin\//, actionType: "admin_action" },
  { method: "DELETE", pattern: /^\/api\/v1\/redaction-profiles\//, actionType: "config_change" },
  { method: "POST", pattern: /^\/api\/v1\/data-lifecycle\//, actionType: "purge_approve" },
];

/**
 * Registers the step-up enforcement: privileged routes without a fresh stepup_at -> 403 STEP_UP_REQUIRED, and every
 * authenticated request runs with its step-up claim in the request context (currentStepUp).
 */
export function registerMfaEnforcement(app: FastifyInstance) {
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.authUser) return; // not authenticated yet — auth middleware will handle

    const url = request.url.split("?")[0];
    const matchedRule = MFA_REQUIRED_PATTERNS.find((rule) => rule.method === request.method && rule.pattern.test(url));
    if (!matchedRule) return; // not a privileged route

    if (!requireStepUp(request.authUser).valid) return sendStepUpRequired(reply, matchedRule.actionType);
  });

  // Callback-style hook: the handler and everything it awaits run inside this store.
  app.addHook("preHandler", (request: FastifyRequest, _reply: FastifyReply, done: (err?: Error) => void) => {
    const u = request.authUser;
    stepUpStore.run({ stepupAt: u?.stepupAt, sid: u?.sid }, done);
  });
}
