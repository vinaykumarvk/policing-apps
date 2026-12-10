/**
 * Forensic wiring of the universal AI sign-off gate (LLD FR-012 §4.10, §8.2; FR-012-legacy §4–§6). The plumbing (audit
 * adapter on audit_event, delegation hook, package routes, startup registry check) is @puda/ai-signoff
 * createDomainSignoff (ADR-006 P3 D-P3-6); the forensic table handlers are in ./ai-signoff-handlers.
 */
import type { FastifyInstance } from "fastify";
import { createDelegationAuth, createJwksResolver } from "@policing-platform/authz";
import { createDomainSignoff, type LegacyStateRegistry } from "@puda/ai-signoff";
import { pool } from "./db";
import { FORENSIC_LEGACY_REGISTRY } from "./ai-signoff-handlers";

export const forensicSignoff = createDomainSignoff({
  app: "forensic",
  pool,
  auditTable: "audit_event",
  registry: FORENSIC_LEGACY_REGISTRY,
  authz: { createDelegationAuth, createJwksResolver },
});

export const { auditSignoff, auditRaise, auditExpired, legacyDeps, startupRegistryCheck } = forensicSignoff;

/** Delegation hook (must be registered BEFORE the session auth middleware). */
export function registerForensicDelegationAuth(app: FastifyInstance): void {
  forensicSignoff.registerDelegationAuth(app);
}

/** Package routes API-SIGN-001..006 (after the session middleware). The registry DB check runs in index.ts. */
export async function registerForensicAiSignoff(app: FastifyInstance, registry?: LegacyStateRegistry): Promise<void> {
  await forensicSignoff.registerRoutes(app, registry);
}
