import { randomUUID } from "node:crypto";
import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import jwt, { JwtPayload, SignOptions } from "jsonwebtoken";
import type { AuthPayload, QueryFn } from "../types";
import type { OidcAuth } from "../auth/oidc-auth";

export interface AuthMiddlewareConfig {
  cookieName: string;
  defaultDevSecret: string;
  queryFn: QueryFn;
  inactivityTimeoutMs?: number;
  publicRoutes?: string[];
  /** When provided, the middleware will attempt RS256 OIDC verification as a fallback when HS256 fails. */
  oidcAuth?: OidcAuth;
  /**
   * Policing apps (LLD FR-015 D-6): the app id is the session JWT's `iss` and `aud` (dopams, forensic, social-media,
   * kavach, cctns-simulator); tokens without the matching iss/aud are refused, so a session from one app is never
   * accepted by another. PUDA (apps/api) passes nothing and keeps its previous behaviour.
   */
  appId?: string;
  /**
   * Opt-in cookie policy (AP KAVACH P12, amendment AM-P05-M2): "strict" = the session cookie is HttpOnly, SameSite=Strict
   * and Secure in production — for UIs served same-origin with their API (dopams-ui, forensic-ui, social-media-ui behind
   * a /api proxy). Unset keeps the previous behaviour (SameSite=None+Secure in production, Lax otherwise) for every
   * other app (PUDA apps/api, citizen, officer, kavach).
   */
  cookieSameSite?: "strict";
  /**
   * Opt-in cookie-only session transport (AP KAVACH PPB-003, amendment AM-PPB003): the session JWT is read ONLY from
   * the session cookie. A request that carries `Authorization: Bearer …` on a non-public route that was not already
   * authenticated by createDelegationAuth (platform delegation token on /api/v1/ai-outputs*) is refused with 401
   * SESSION_COOKIE_REQUIRED, even when a session cookie is present too; the header is never used as a fallback.
   * Enabled for dopams-api, forensic-api and social-media-api. Default false keeps the previous cookie-or-bearer
   * behaviour for every other caller (PUDA apps/api, kavach-api, platform-api).
   */
  cookieOnly?: boolean;
}

/** FR-015 D-6 / ADR-K9: app sessions last at most 15 minutes. */
export const MAX_SESSION_SECONDS = 900;
export const DEFAULT_SESSION_DURATION = "15m";

/** `^\d+(s|m|h)?$` (bare number = seconds) → seconds; anything else → null. */
export function parseDurationSeconds(value: string): number | null {
  const m = /^(\d+)(s|m|h)?$/.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2] ?? "s";
  return unit === "h" ? n * 3600 : unit === "m" ? n * 60 : n;
}

/** Session lifetime from JWT_EXPIRES_IN (default 15m), never above 900 s (the startup guard refuses larger values). */
export function sessionLifetimeSeconds(raw: string | undefined = process.env.JWT_EXPIRES_IN): number {
  const parsed = parseDurationSeconds(raw ?? DEFAULT_SESSION_DURATION);
  if (parsed === null || parsed <= 0) return MAX_SESSION_SECONDS;
  return Math.min(parsed, MAX_SESSION_SECONDS);
}

const DEFAULT_PUBLIC_ROUTES = [
  "/health",
  "/ready",
  "/api/v1/auth/login",
  "/api/v1/auth/ldap/login",
  "/api/v1/auth/logout",
  // Platform SSO token exchange is pre-auth: it mints the local session.
  "/api/v1/auth/platform-sso",
  // FR-015 API-DOM-AUTH-002: public auth configuration for the domain Login screen.
  "/api/v1/auth/config",
];

const OIDC_PUBLIC_ROUTES = [
  "/api/v1/auth/oidc/authorize",
  "/api/v1/auth/oidc/callback",
];

function getJwtSecret(defaultDevSecret: string): string {
  if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
    throw new Error("FATAL: JWT_SECRET must be set in production");
  }
  return process.env.JWT_SECRET || defaultDevSecret;
}

export function createAuthMiddleware(config: AuthMiddlewareConfig) {
  const {
    cookieName,
    defaultDevSecret,
    queryFn,
    inactivityTimeoutMs = 15 * 60 * 1000,
    publicRoutes: customPublicRoutes,
    oidcAuth,
    appId,
    cookieSameSite,
    cookieOnly = false,
  } = config;
  const issuerAudience = appId ? { issuer: appId, audience: appId } : {};

  // Merge OIDC public routes when OIDC is enabled
  const publicRoutes = customPublicRoutes
    ? customPublicRoutes
    : oidcAuth
      ? [...DEFAULT_PUBLIC_ROUTES, ...OIDC_PUBLIC_ROUTES]
      : DEFAULT_PUBLIC_ROUTES;

  const jwtSecret = getJwtSecret(defaultDevSecret);

  function verifyToken(token: string): AuthPayload | null {
    try {
      const payload = jwt.verify(token, jwtSecret, { algorithms: ["HS256"], ...issuerAudience }) as JwtPayload;
      if (!payload.userId || !payload.userType) return null;
      const authPayload: AuthPayload = {
        userId: payload.userId as string,
        userType: payload.userType as string,
        roles: (payload.roles as string[]) || [],
        jti: (payload.jti as string) || "",
        unitId: (payload.unitId as string) || null,
      };
      if (Array.isArray(payload.scopePaths)) authPayload.scopePaths = payload.scopePaths as string[];
      if (Array.isArray(payload.postings)) authPayload.postings = payload.postings as AuthPayload["postings"];
      if (typeof payload.tenant === "string") authPayload.tenant = payload.tenant;
      return authPayload;
    } catch {
      return null;
    }
  }

  function generateToken(user: {
    user_id: string;
    user_type: string;
    roles: string[];
    unit_id?: string | null;
    scopePaths?: string[];
    postings?: AuthPayload["postings"];
    tenant?: string;
  }): string {
    const claims: Record<string, unknown> = {
      userId: user.user_id,
      userType: user.user_type,
      roles: user.roles,
      unitId: user.unit_id || null,
      jti: randomUUID(),
    };
    if (user.scopePaths) claims.scopePaths = user.scopePaths;
    if (user.postings) claims.postings = user.postings;
    if (user.tenant !== undefined) claims.tenant = user.tenant;
    return jwt.sign(claims, jwtSecret, {
      algorithm: "HS256",
      expiresIn: sessionLifetimeSeconds(),
      ...issuerAudience,
    } as SignOptions);
  }

  function setAuthCookie(reply: FastifyReply, token: string): void {
    const isProduction = process.env.NODE_ENV === "production";
    reply.setCookie(cookieName, token, {
      httpOnly: true,
      secure: isProduction,
      sameSite: cookieSameSite === "strict" ? "strict" : isProduction ? "none" : "lax",
      path: "/",
      maxAge: sessionLifetimeSeconds(),
    });
  }

  function clearAuthCookie(reply: FastifyReply): void {
    reply.clearCookie(cookieName, { path: "/" });
  }

  async function checkTokenRevocation(jti: string, userId: string, iat: number): Promise<boolean> {
    const denyResult = await queryFn(
      "SELECT 1 FROM auth_token_denylist WHERE jti = $1",
      [jti]
    );
    if (denyResult.rows.length > 0) return true;

    const userResult = await queryFn(
      "SELECT tokens_revoked_before FROM user_account WHERE user_id = $1",
      [userId]
    );
    if (userResult.rows.length > 0 && userResult.rows[0].tokens_revoked_before) {
      const revokedBefore = new Date(userResult.rows[0].tokens_revoked_before).getTime() / 1000;
      if (iat < revokedBefore) return true;
    }

    return false;
  }

  async function revokeToken(jti: string, userId: string, expiresAt: Date): Promise<void> {
    await queryFn(
      "INSERT INTO auth_token_denylist (jti, user_id, expires_at) VALUES ($1, $2, $3) ON CONFLICT (jti) DO NOTHING",
      [jti, userId, expiresAt]
    );
  }

  async function revokeAllUserTokens(userId: string): Promise<void> {
    await queryFn(
      "UPDATE user_account SET tokens_revoked_before = NOW() WHERE user_id = $1",
      [userId]
    );
  }

  async function checkSessionInactivity(jti: string, _userId: string): Promise<boolean> {
    // Compared on the DATABASE clock (the same clock that wrote last_activity_at): mixing it with the app host's
    // Date.now() turned any host/DB clock drift > 15 min (e.g. a Docker VM after sleep) into a spurious
    // SESSION_INACTIVE for a session created seconds earlier (seen as the intermittent forensic crud/TC-044 401s, P09).
    const result = await queryFn(
      "SELECT (now() - last_activity_at) > ($2::double precision * interval '1 millisecond') AS inactive FROM auth_session_activity WHERE jti = $1",
      [jti, inactivityTimeoutMs]
    );
    if (result.rows.length === 0) return false;
    return result.rows[0].inactive === true;
  }

  async function updateSessionActivity(jti: string, userId: string): Promise<void> {
    try {
      await queryFn(
        `INSERT INTO auth_session_activity (jti, user_id, last_activity_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (jti) DO UPDATE SET last_activity_at = NOW()
         WHERE auth_session_activity.last_activity_at < NOW() - INTERVAL '1 minute'`,
        [jti, userId]
      );
    } catch (err) {
      if (typeof process !== "undefined" && process.env.NODE_ENV !== "test") {
        console.warn("[AUTH] Failed to update session activity:", err);
      }
    }
  }

  function register(app: FastifyInstance): void {
    app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
      const url = request.url.split("?")[0];
      if (publicRoutes.some((r) => url === r)) return;
      // SU-DELEGATION-TOKEN createDelegationAuth (dopams/forensic/social-media, /api/v1/ai-outputs* only) runs first and
      // has already authenticated this request with a verified platform delegation token.
      if (request.authUser && request.signoffPrincipalSource === "delegation") return;

      const authHeader = request.headers.authorization;
      const cookieToken = (request.cookies as Record<string, string> | undefined)?.[cookieName];
      if (cookieOnly && typeof authHeader === "string" && /^bearer\s/i.test(authHeader)) {
        // AM-PPB003: browser sessions are cookie-only; a bearer credential that createDelegationAuth did not accept is
        // refused outright (no fallback to the header, and no silent preference for a cookie sent alongside it).
        reply.code(401).send({
          error: "SESSION_COOKIE_REQUIRED",
          message: "Session tokens are accepted only from the session cookie; Authorization: Bearer is not accepted here",
          statusCode: 401,
        });
        return;
      }
      const token = cookieOnly
        ? cookieToken || null
        : cookieToken || (authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null);
      if (!token) {
        reply.code(401).send({ error: "AUTHENTICATION_REQUIRED", message: "Missing authentication", statusCode: 401 });
        return;
      }
      // Try local HS256 JWT first, then OIDC RS256 as fallback
      let payload = verifyToken(token);
      if (!payload && oidcAuth) {
        payload = await oidcAuth.verifyIdToken(token);
      }
      if (!payload) {
        reply.code(401).send({ error: "INVALID_TOKEN", message: "Token is invalid or expired", statusCode: 401 });
        return;
      }

      const decoded = jwt.decode(token) as JwtPayload | null;
      const iat = decoded?.iat || 0;
      if (payload.jti) {
        const isRevoked = await checkTokenRevocation(payload.jti, payload.userId, iat);
        if (isRevoked) {
          reply.code(401).send({ error: "TOKEN_REVOKED", message: "Token has been revoked", statusCode: 401 });
          return;
        }

        const isInactive = await checkSessionInactivity(payload.jti, payload.userId);
        if (isInactive) {
          reply.code(401).send({ error: "SESSION_INACTIVE", message: "Session expired due to inactivity", statusCode: 401 });
          return;
        }

        await updateSessionActivity(payload.jti, payload.userId);
      }

      // Block MFA_CHALLENGE tokens from accessing anything except the MFA verify endpoint
      if (payload.userType === "MFA_CHALLENGE") {
        const mfaUrl = request.url.split("?")[0];
        if (!mfaUrl.startsWith("/api/v1/auth/mfa/")) {
          reply.code(403).send({ error: "MFA_REQUIRED", message: "MFA verification required to access this resource", statusCode: 403 });
          return;
        }
      }

      request.authUser = payload;
      request.authToken = token;
    });
  }

  return {
    register,
    verifyToken,
    generateToken,
    setAuthCookie,
    clearAuthCookie,
    checkTokenRevocation,
    revokeToken,
    revokeAllUserTokens,
  };
}

export type AuthMiddleware = ReturnType<typeof createAuthMiddleware>;
