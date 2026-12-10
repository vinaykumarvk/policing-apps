// Step-up (ADR-006 D-P1-5), moved from apps/forensic-api/src/middleware/auth.ts to the chassis in ADR-006 P3-02 (D-P3-2)
// with unchanged behaviour.
//
// platform-api sets reverified_at on the session after a TOTP re-verification; tokens minted within 15 minutes of it
// carry stepup_at (request.authUser.stepupAt, epoch seconds). Privileged operations need a step-up no older than that.
// Which routes are privileged is the service's configuration (registerStepUpEnforcement(app, rules)).
import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/** A step-up older than this no longer authorises a privileged operation. */
export const STEPUP_VALIDITY_SECONDS = 15 * 60;
/** Tolerance for a stepup_at slightly ahead of this host's clock (matches the token verifier). */
export const STEPUP_FUTURE_TOLERANCE_SECONDS = 30;

/** True when `stepupAt` (epoch seconds) is present and within STEPUP_VALIDITY_SECONDS of `now`. */
export function isStepUpFresh(stepupAt: number | undefined | null, now: Date = new Date()): boolean {
  if (typeof stepupAt !== "number" || !Number.isFinite(stepupAt)) return false;
  const age = now.getTime() / 1000 - stepupAt;
  return age >= -STEPUP_FUTURE_TOLERANCE_SECONDS && age <= STEPUP_VALIDITY_SECONDS;
}

/** Whether the caller's platform token carries a fresh step-up claim. */
export function requireStepUp(authUser: { stepupAt?: number } | undefined | null, now: Date = new Date()): { valid: boolean } {
  return { valid: isStepUpFresh(authUser?.stepupAt, now) };
}

/** 403 {error: {code: STEP_UP_REQUIRED, message, action}} (D-P1-5; same error shape as the token refusals). */
export function sendStepUpRequired(reply: FastifyReply, action: string): FastifyReply {
  return reply.code(403).send({
    error: { code: "STEP_UP_REQUIRED", message: "This operation requires a recent authenticator re-verification", action },
  });
}

/** The verified step-up of the request in progress, for code that runs below the route (e.g. a publish handler). */
export interface StepUpContext {
  stepupAt?: number;
  sid?: string;
}
const stepUpStore = new AsyncLocalStorage<StepUpContext>();

/** Step-up claim of the current request; empty outside a request (schedulers, workers). */
export function currentStepUp(): StepUpContext {
  return stepUpStore.getStore() ?? {};
}

/** A privileged route: requests with this method whose path (query string ignored) matches need a fresh step-up. */
export interface StepUpRule {
  method: string;
  pattern: RegExp;
  /** Reported as error.action in the 403 body. */
  actionType: string;
}

/**
 * Registers the step-up enforcement: privileged routes (rules) without a fresh stepup_at -> 403 STEP_UP_REQUIRED, and
 * every request runs its handler with its step-up claim in the request context (currentStepUp). Register after the
 * platform auth hook so request.authUser is set.
 */
export function registerStepUpEnforcement(app: FastifyInstance, rules: readonly StepUpRule[]): void {
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.authUser) return; // not authenticated yet — auth middleware will handle

    const url = request.url.split("?")[0];
    const matchedRule = rules.find((rule) => rule.method === request.method && rule.pattern.test(url));
    if (!matchedRule) return; // not a privileged route

    if (!requireStepUp(request.authUser).valid) return sendStepUpRequired(reply, matchedRule.actionType);
  });

  // Callback-style hook: the handler and everything it awaits run inside this store.
  app.addHook("preHandler", (request: FastifyRequest, _reply: FastifyReply, done: (err?: Error) => void) => {
    const u = request.authUser;
    stepUpStore.run({ stepupAt: u?.stepupAt, sid: u?.sid }, done);
  });
}
