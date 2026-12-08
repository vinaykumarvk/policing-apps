import type { FastifyInstance } from "fastify";
import { createPlatformTokenAuth, platformJwksFromEnv, usernameMappedUpsertActor } from "@puda/api-core";
import { query } from "../db";

export type { AuthPayload } from "@puda/api-core";

/** Public paths: health probes only. Every other route needs a platform access token (ADR-006 D-P1-1). */
export const PUBLIC_ROUTES = ["/health", "/ready"];

/**
 * ADR-006 P1-05: social-media accepts only platform access tokens (at+jwt, aud "social-media") from the
 * pp_at_social-media cookie or Authorization: Bearer. Sessions, refresh, logout and MFA live in platform-api.
 */
export function registerAuthMiddleware(app: FastifyInstance): void {
  createPlatformTokenAuth({
    audience: "social-media",
    jwks: platformJwksFromEnv(),
    queryFn: query,
    publicRoutes: PUBLIC_ROUTES,
    // D-P1-8: the token's preferred_username resolves to the existing local actor (its user_id); else a new actor.
    upsertActor: usernameMappedUpsertActor,
  }).register(app);
}
