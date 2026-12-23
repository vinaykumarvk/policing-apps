/**
 * DOPAMS wiring of the universal AI sign-off gate (LLD FR-012 §4.10, §8.2; FR-012-legacy §4–§6). The plumbing (audit
 * adapter on audit_event, delegation hook, package routes, startup registry check) is @puda/ai-signoff
 * createDomainSignoff (ADR-006 P3 D-P3-6); the dopams table handlers are in ./ai-signoff-handlers.
 */
import type { FastifyInstance } from "fastify";
import { createDelegationAuth, createJwksResolver } from "@policing-platform/authz";
import { createDomainSignoff, type LegacyStateRegistry } from "@puda/ai-signoff";
import { createInternalCallerGuard, delegationTokenRequestOn, inAuditTransaction, type InternalCallerGuardOptions } from "@puda/api-core";
import { pool } from "./db";
import { enqueueAuditEvent, signoffAuditInput } from "./events/audit-events";
import { kickOutboxRelay } from "./events/event-relay";
import { DOPAMS_LEGACY_REGISTRY } from "./ai-signoff-handlers";

export const dopamsSignoff = createDomainSignoff({
  app: "dopams",
  pool,
  auditTable: "audit_event",
  registry: DOPAMS_LEGACY_REGISTRY,
  authz: { createDelegationAuth, createJwksResolver },
  // ADR-006 D-P4-4: every sign-off audit row emits audit.event.v1 in its own transaction
  auditEvents: {
    idColumn: "audit_id",
    inTransaction: inAuditTransaction,
    enqueue: (client, row) => enqueueAuditEvent(client, signoffAuditInput(row)),
    afterCommit: kickOutboxRelay,
  },
});

export const { auditSignoff, auditRaise, auditExpired, legacyDeps, startupRegistryCheck } = dopamsSignoff;

/**
 * ADR-006 D-P7-5 (p7-contract.md section 5): a delegation-token request on /api/v1/ai-outputs* (an FR-012 delegated
 * command) must carry the Google ID token of caller kavach-api in X-Serverless-Authorization when
 * INTERNAL_CALLER_AUTH=required (audience INTERNAL_CALLER_AUDIENCE). Officers' own requests are not guarded.
 */
export function createAiOutputsCallerGuard(opts: Omit<InternalCallerGuardOptions, "callers" | "when"> = {}) {
  return createInternalCallerGuard({ ...opts, callers: ["kavach-api"], when: delegationTokenRequestOn("/api/v1/ai-outputs") });
}

/** Internal caller guard, then the delegation hook (both BEFORE the session auth middleware). */
export function registerDopamsDelegationAuth(app: FastifyInstance): void {
  app.addHook("onRequest", createAiOutputsCallerGuard());
  dopamsSignoff.registerDelegationAuth(app);
}

/** Package routes API-SIGN-001..006 (after the session middleware). The registry DB check runs in index.ts. */
export async function registerDopamsAiSignoff(app: FastifyInstance, registry?: LegacyStateRegistry): Promise<void> {
  await dopamsSignoff.registerRoutes(app, registry);
}
