/**
 * DOPAMS wiring of the universal AI sign-off gate (LLD FR-012 §4.10, §8.2; FR-012-legacy §4–§6). The plumbing (audit
 * adapter on audit_event, delegation hook, package routes, startup registry check) is @puda/ai-signoff
 * createDomainSignoff (ADR-006 P3 D-P3-6); the dopams table handlers are in ./ai-signoff-handlers.
 */
import type { FastifyInstance } from "fastify";
import { createDelegationAuth, createJwksResolver } from "@policing-platform/authz";
import { createDomainSignoff, type LegacyStateRegistry } from "@puda/ai-signoff";
import { pool } from "./db";
import { DOPAMS_LEGACY_REGISTRY } from "./ai-signoff-handlers";

export const dopamsSignoff = createDomainSignoff({
  app: "dopams",
  pool,
  auditTable: "audit_event",
  registry: DOPAMS_LEGACY_REGISTRY,
  authz: { createDelegationAuth, createJwksResolver },
});

export const { auditSignoff, auditRaise, auditExpired, legacyDeps, startupRegistryCheck } = dopamsSignoff;

/** Delegation hook (must be registered BEFORE the session auth middleware). */
export function registerDopamsDelegationAuth(app: FastifyInstance): void {
  dopamsSignoff.registerDelegationAuth(app);
}

/** Package routes API-SIGN-001..006 (after the session middleware). The registry DB check runs in index.ts. */
export async function registerDopamsAiSignoff(app: FastifyInstance, registry?: LegacyStateRegistry): Promise<void> {
  await dopamsSignoff.registerRoutes(app, registry);
}
