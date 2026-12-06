import { FastifyInstance } from "fastify";
import { createJwksResolver } from "@policing-platform/authz";
import { createAuthRoutes, createAuthMiddleware, registerAuthConfigRoute, registerPlatformSsoRoute } from "@puda/api-core";
import { query } from "../db";
import { DEV_JWT_SECRET } from "../middleware/auth";

const auth = createAuthMiddleware({
  cookieOnly: true, // PPB-003 (AM-PPB003): session JWT from the cookie only; Authorization: Bearer -> 401 SESSION_COOKIE_REQUIRED
  cookieName: "dopams_auth",
  cookieSameSite: "strict", // AM-P05-M2: same-origin UI behind a /api proxy; HttpOnly, Secure in production
  defaultDevSecret: DEV_JWT_SECRET,
  queryFn: query,
  appId: "dopams",
});

const baseRegister = createAuthRoutes({ queryFn: query, auth });

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  await baseRegister(app);

  // FR-015 API-DOM-AUTH-002: public auth configuration for the Login screen.
  registerAuthConfigRoute(app);

  // FR-015 WP-1 (D-1): the shared platform launch-token exchange — EdDSA launch token verified against the platform
  // JWKS (aud "dopams"), single-use nonce consumed before mapping, exact-username mapping, no fallback account.
  // The JWKS resolver is created once per app build.
  registerPlatformSsoRoute(app, {
    // AM-P05-M2: cookie-only session — the 200 body is { user } only; the session JWT never reaches browser JS.
    omitTokenInBody: true,
    appId: "dopams",
    auth,
    queryFn: query,
    jwks: createJwksResolver({
      publicKeysJson: process.env.PLATFORM_TOKEN_PUBLIC_KEYS,
      jwksUrl: process.env.PLATFORM_TOKEN_JWKS_URL,
      cacheSeconds: Number(process.env.PLATFORM_TOKEN_JWKS_CACHE_SECONDS ?? 300),
    }),
  });

  // FR-01: LDAP authentication stub (schema-ready, awaits infrastructure)
  app.post("/api/v1/auth/ldap", {
    schema: {
      tags: ["auth"],
      body: {
        type: "object",
        additionalProperties: false,
        required: ["username", "password", "domain"],
        properties: {
          username: { type: "string", minLength: 1, maxLength: 255 },
          password: { type: "string", minLength: 1 },
          domain: { type: "string", minLength: 1, maxLength: 255 },
        },
      },
    },
  }, async (_request, reply) => {
    reply.code(501);
    return {
      error: "LDAP_NOT_CONFIGURED",
      message: "LDAP integration requires infrastructure setup",
    };
  });
}
