/**
 * Social Media wiring of the universal AI sign-off gate (LLD FR-012 §4.10, §8.2; FR-012-legacy §4–§6). The plumbing
 * (audit adapter on audit_log, delegation hook, package routes, startup registry check) is @puda/ai-signoff
 * createDomainSignoff (ADR-006 P3 D-P3-6); the social-media table handlers are in ./ai-signoff-handlers.
 */
import type { FastifyInstance } from "fastify";
import { createDelegationAuth, createJwksResolver } from "@policing-platform/authz";
import { createDomainSignoff, type LegacyStateRegistry } from "@puda/ai-signoff";
import { inAuditTransaction } from "@puda/api-core";
import { pool } from "./db";
import { enqueueAuditEvent, signoffAuditInput } from "./events/audit-events";
import { kickOutboxRelay } from "./events/event-relay";
import { SM_LEGACY_REGISTRY } from "./ai-signoff-handlers";

export const smSignoff = createDomainSignoff({
  app: "social-media",
  pool,
  auditTable: "audit_log",
  registry: SM_LEGACY_REGISTRY,
  authz: { createDelegationAuth, createJwksResolver },
  // ADR-006 D-P4-4: every sign-off audit_log row enqueues its audit.event.v1 in the row's transaction
  auditEvents: {
    idColumn: "audit_id",
    inTransaction: (db, fn) => inAuditTransaction(db, fn),
    enqueue: (client, row) => enqueueAuditEvent(client, signoffAuditInput(row)),
    afterCommit: kickOutboxRelay,
  },
});

export const { auditSignoff, auditRaise, auditRaiseInTx, auditExpired, legacyDeps, startupRegistryCheck } = smSignoff;

/** Delegation hook (must be registered BEFORE the session auth middleware). */
export function registerSmDelegationAuth(app: FastifyInstance): void {
  smSignoff.registerDelegationAuth(app);
}

/** Package routes API-SIGN-001..006 (after the session middleware). The registry DB check runs in index.ts. */
export async function registerSmAiSignoff(app: FastifyInstance, registry?: LegacyStateRegistry): Promise<void> {
  await smSignoff.registerRoutes(app, registry);
}
