import { createAuthMiddleware } from "@puda/api-core";
import { query } from "../db";

// Re-export types so existing imports still work
export type { AuthPayload } from "@puda/api-core";

/** Single source of truth for the dev-only JWT secret. Import this constant
 *  whenever you need to create an auth middleware instance elsewhere (e.g.
 *  LDAP, OIDC conditional blocks in app.ts). */
export const DEV_JWT_SECRET = "dopams-dev-secret-DO-NOT-USE-IN-PRODUCTION";

// Defense-in-depth: fail fast at module load if production is missing JWT_SECRET
if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
  throw new Error(
    "FATAL: JWT_SECRET environment variable must be set in production. " +
      "Refusing to start with the hardcoded dev secret.",
  );
}

const auth = createAuthMiddleware({
  cookieOnly: true, // PPB-003 (AM-PPB003): session JWT from the cookie only; Authorization: Bearer -> 401 SESSION_COOKIE_REQUIRED
  cookieName: "dopams_auth",
  cookieSameSite: "strict", // AM-P05-M2: same-origin UI behind a /api proxy; HttpOnly, Secure in production
  defaultDevSecret: DEV_JWT_SECRET,
  queryFn: query,
  appId: "dopams",
  publicRoutes: [
    "/health",
    "/ready",
    "/api/v1/auth/login",
    "/api/v1/auth/ldap/login",
    "/api/v1/auth/logout",
    // Platform launch-token exchange (token is verified inside the handler)
    "/api/v1/auth/platform-sso",
    // FR-015 API-DOM-AUTH-002: public auth configuration for the Login screen
    "/api/v1/auth/config",
  ],
});

export const verifyToken = auth.verifyToken;
export const generateToken = auth.generateToken;
export const setAuthCookie = auth.setAuthCookie;
export const clearAuthCookie = auth.clearAuthCookie;
export const checkTokenRevocation = auth.checkTokenRevocation;
export const revokeToken = auth.revokeToken;
export const revokeAllUserTokens = auth.revokeAllUserTokens;

export function registerAuthMiddleware(app: import("fastify").FastifyInstance) {
  auth.register(app);
}
