import type { FastifyInstance } from "fastify";
import { createPlatformTokenAuth, platformJwksFromEnv, usernameMappedUpsertActor } from "@puda/api-core";
import { query } from "../db";

// Re-export types so existing imports still work
export type { AuthPayload } from "@puda/api-core";

/** Public paths: health probes only. Every other route needs a platform access token (ADR-006 D-P1-1). */
export const PUBLIC_ROUTES = ["/health", "/ready"];

/**
 * ADR-006 P1-05: DOPAMS accepts only platform access tokens (at+jwt, aud "dopams") from the pp_at_dopams cookie or
 * Authorization: Bearer. Sessions, refresh, logout and step-up live in platform-api. Built per app instance so the
 * JWKS is read when the app is built.
 */
export function registerAuthMiddleware(app: FastifyInstance): void {
  createPlatformTokenAuth({
    audience: "dopams",
    jwks: platformJwksFromEnv(),
    queryFn: query,
    publicRoutes: PUBLIC_ROUTES,
    // D-P1-8: the token's preferred_username resolves to the existing local actor (its user_id); else a new actor.
    upsertActor: usernameMappedUpsertActor,
  }).register(app);
}
