import { FastifyInstance } from "fastify";
import { registerPlatformAuthMeRoute } from "@puda/api-core";

/**
 * ADR-006 P1-05: the only auth route left in forensic is GET /api/v1/auth/me, which returns the identity of the
 * verified platform access token. Login, logout, SSO and step-up verification live in platform-api.
 */
export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  registerPlatformAuthMeRoute(app);
}
