import { FastifyInstance } from "fastify";
import { createJwksResolver } from "@policing-platform/authz";
import { createAuthRoutes, createAuthMiddleware, registerAuthConfigRoute, registerPlatformSsoRoute } from "@puda/api-core";
import { query } from "../db";

const auth = createAuthMiddleware({
  cookieOnly: true, // PPB-003 (AM-PPB003): session JWT from the cookie only; Authorization: Bearer -> 401 SESSION_COOKIE_REQUIRED
  cookieName: "sm_auth",
  cookieSameSite: "strict", // AM-P05-M2: same-origin UI behind a /api proxy; HttpOnly, Secure in production
  defaultDevSecret: "sm-dev-secret-DO-NOT-USE-IN-PRODUCTION",
  queryFn: query,
  appId: "social-media",
});

const baseAuthRoutes = createAuthRoutes({ queryFn: query, auth });

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  await baseAuthRoutes(app);

  // FR-015 API-DOM-AUTH-002: public auth configuration for the Login screen.
  registerAuthConfigRoute(app);

  // FR-015 WP-1 (D-1): the shared platform launch-token exchange — EdDSA launch token verified against the platform
  // JWKS (aud "social-media"), single-use nonce consumed before mapping, exact-username mapping, no fallback account.
  // The JWKS resolver is created once per app build.
  registerPlatformSsoRoute(app, {
    // AM-P05-M2: cookie-only session — the 200 body is { user } only; the session JWT never reaches browser JS.
    omitTokenInBody: true,
    appId: "social-media",
    auth,
    queryFn: query,
    jwks: createJwksResolver({
      publicKeysJson: process.env.PLATFORM_TOKEN_PUBLIC_KEYS,
      jwksUrl: process.env.PLATFORM_TOKEN_JWKS_URL,
      cacheSeconds: Number(process.env.PLATFORM_TOKEN_JWKS_CACHE_SECONDS ?? 300),
    }),
  });
}
