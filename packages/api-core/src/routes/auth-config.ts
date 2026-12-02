// API-DOM-AUTH-002 domainGetAuthConfig (LLD FR-015 WP-4): public, rate-limited by the app's global limiter.
// Tells the domain Login screen whether direct login is enabled and where the platform sign-in lives.
import type { FastifyInstance } from "fastify";
import { isDirectLoginEnabled } from "../auth/direct-login";

export const DEFAULT_PLATFORM_LOGIN_URL = "http://localhost:8088/";

export function registerAuthConfigRoute(app: FastifyInstance): void {
  app.get(
    "/api/v1/auth/config",
    {
      schema: {
        tags: ["auth"],
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            required: ["directLogin", "platformLoginUrl"],
            properties: {
              directLogin: { type: "boolean" },
              platformLoginUrl: { type: "string" },
            },
          },
        },
      },
    },
    async () => ({
      directLogin: isDirectLoginEnabled(),
      platformLoginUrl: (process.env.PLATFORM_LOGIN_URL ?? "").trim() || DEFAULT_PLATFORM_LOGIN_URL,
    }),
  );
}
