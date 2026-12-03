// API-DOM-AUTH-001 / API-KAV-AUTH-001 — the one platform launch-token exchange (LLD FR-015 D-1, §2.3, D-4).
// POST /api/v1/auth/platform-sso {token}: verify the EdDSA launch token against the platform JWKS (aud = appId),
// consume its single-use nonce BEFORE user mapping, map the subject by exact username (no fallback account), then
// issue the app session (iss = aud = appId, ≤ 15 min) carrying the launch scope (j, postings, t).
// Logs carry the jti only — never the token.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  PlatformTokenError,
  jwksResolverKind,
  verifyPlatformToken,
  type JwksResolver,
  type LaunchClaims,
} from "@policing-platform/authz";
import { sendError } from "../errors";
import type { AuthMiddleware } from "../middleware/auth-middleware";
import type { QueryFn } from "../types";

export const PLATFORM_SSO_ROUTE = "/api/v1/auth/platform-sso";
export const PLATFORM_SSO_RATE_LIMIT = { max: 10, timeWindow: "1 minute" } as const;

export interface PlatformSsoUser {
  user_id: string;
  username: string;
  full_name: string | null;
  user_type: string;
  unit_id: string | null;
}

type GenerateTokenInput = Parameters<AuthMiddleware["generateToken"]>[0];

export interface PlatformSsoOptions {
  appId: "dopams" | "forensic" | "social-media" | "kavach";
  /** from createAuthMiddleware: generateToken, setAuthCookie (kavach: its own session module; generateToken may be async) */
  auth: {
    generateToken: (user: GenerateTokenInput) => string | Promise<string>;
    setAuthCookie: AuthMiddleware["setAuthCookie"];
  };
  queryFn: QueryFn;
  jwks: JwksResolver | null;
  /** kavach only (FR-012 verifies it in onVerified). */
  bodyExtra?: "delegationToken";
  /**
   * Throws a mapped error (`statusCode` + `code`) to abort (kavach). Its result is the "verified context" handed to
   * findUser / findRoles / onIssued / responseUser (kavach: the verified delegation principal).
   */
  onVerified?: (claims: LaunchClaims, body: Record<string, unknown>) => Promise<unknown>;
  /** Forensic step-up (WP-5). */
  onSession?: (user: { user_id: string }, claims: LaunchClaims) => Promise<void>;
  /** Override the user lookup (kavach has no local user table: the platform claims are the identity). */
  findUser?: (username: string, claims: LaunchClaims, verified: unknown) => Promise<PlatformSsoUser | null>;
  /** Override the role lookup. */
  findRoles?: (userId: string, claims: LaunchClaims, verified: unknown) => Promise<string[]>;
  /**
   * Override the single-use nonce (D-4): resolves true when this call consumed the nonce, false on a replay. Default:
   * the app DB's sso_launch_nonce table (the kavach DB has none; kavach-api supplies its own).
   */
  consumeNonce?: (claims: LaunchClaims) => Promise<boolean>;
  /** After the session token is minted, before the cookie is set (kavach: keep the delegation token server-side). */
  onIssued?: (issued: { token: string; user: PlatformSsoUser; roles: string[] }, claims: LaunchClaims, verified: unknown) => Promise<void>;
  /** Shape of `user` in the 200 response (kavach: contract SessionUser). Default: the local user row plus roles. */
  responseUser?: (user: PlatformSsoUser, roles: string[], claims: LaunchClaims, verified: unknown) => Record<string, unknown>;
  /**
   * Cookie-only session (kavach, contract amendment for review M-2): the 200 body is `{ user }` only — the session token
   * travels solely in the httpOnly cookie, so no same-origin script can read it. Default false (domain apps unchanged).
   */
  omitTokenInBody?: boolean;
  /** Clock (tests). */
  now?: () => Date;
}

const MESSAGES: Record<string, string> = {
  PLATFORM_SSO_NOT_CONFIGURED: "Platform SSO is not enabled",
  PLATFORM_SSO_TOKEN_INVALID: "Launch token is invalid or expired",
  PLATFORM_SSO_TOKEN_REPLAYED: "Launch token has already been used",
  PLATFORM_SSO_NO_LOCAL_USER: "No local user is mapped for this platform subject",
};

function bodySchema(bodyExtra?: "delegationToken") {
  const properties: Record<string, unknown> = { token: { type: "string", minLength: 16, maxLength: 4096 } };
  const required = ["token"];
  if (bodyExtra === "delegationToken") {
    properties.delegationToken = { type: "string", minLength: 16, maxLength: 8192 };
    required.push("delegationToken");
  }
  return { type: "object", additionalProperties: false, required, properties };
}

export function registerPlatformSsoRoute(app: FastifyInstance, o: PlatformSsoOptions): void {
  const now = o.now ?? (() => new Date());
  app.log.info(`[AUTH] jwks=${jwksResolverKind(o.jwks)} app=${o.appId}`);

  const findUser =
    o.findUser ??
    (async (username: string): Promise<PlatformSsoUser | null> => {
      const result = await o.queryFn(
        `SELECT user_id, username, full_name, user_type, unit_id
           FROM user_account
          WHERE username = $1 AND is_active = true
          LIMIT 1`,
        [username],
      );
      return (result.rows[0] as PlatformSsoUser | undefined) ?? null;
    });

  const findRoles =
    o.findRoles ??
    (async (userId: string): Promise<string[]> => {
      const result = await o.queryFn(
        `SELECT r.role_key FROM user_role ur JOIN role r ON r.role_id = ur.role_id WHERE ur.user_id = $1`,
        [userId],
      );
      return result.rows.map((row: { role_key: string }) => row.role_key);
    });

  const refuse = (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    code: keyof typeof MESSAGES,
    jti?: string,
  ) => {
    const entry = { event: "platform_sso", app: o.appId, outcome: code, ...(jti ? { jti } : {}) };
    if (code === "PLATFORM_SSO_TOKEN_REPLAYED" || code === "PLATFORM_SSO_NOT_CONFIGURED") request.log.warn(entry, "platform SSO refused");
    else request.log.info(entry, "platform SSO refused");
    sendError(reply, status, code, MESSAGES[code]);
    return reply;
  };

  app.post(
    PLATFORM_SSO_ROUTE,
    {
      config: {
        rateLimit: {
          ...PLATFORM_SSO_RATE_LIMIT,
          errorResponseBuilder: (_req: FastifyRequest, ctx: { after: string }) => ({
            statusCode: 429,
            code: "RATE_LIMITED",
            error: "RATE_LIMITED",
            message: `Too many sign-in attempts; try again in ${ctx.after}`,
          }),
        },
      },
      schema: { tags: ["auth"], body: bodySchema(o.bodyExtra) },
    },
    async (request, reply) => {
      const body = request.body as Record<string, unknown> & { token: string };
      // 1. No verification keys configured → 503 (fail closed, never a fallback).
      if (!o.jwks) return refuse(request, reply, 503, "PLATFORM_SSO_NOT_CONFIGURED");

      // 2. EdDSA verification (alg/kid checked before signature; aud = this app).
      let claims: LaunchClaims;
      try {
        claims = await verifyPlatformToken(body.token, { kind: "launch", expectedAud: o.appId, jwks: o.jwks, now: now() });
      } catch (err) {
        if (err instanceof PlatformTokenError && err.code === "PLATFORM_SSO_NOT_CONFIGURED") {
          return refuse(request, reply, 503, "PLATFORM_SSO_NOT_CONFIGURED");
        }
        return refuse(request, reply, 401, "PLATFORM_SSO_TOKEN_INVALID");
      }

      // 3. App-specific checks (kavach: scope + delegation token).
      const verified = o.onVerified ? await o.onVerified(claims, body) : undefined;

      // 4. Single-use nonce, consumed BEFORE user mapping (D-4): replays of tokens for unmapped users fail too.
      if (o.consumeNonce) {
        if (!(await o.consumeNonce(claims))) return refuse(request, reply, 401, "PLATFORM_SSO_TOKEN_REPLAYED", claims.n);
      } else {
        const exp = Math.ceil(claims.e / 1000);
        const consumed = await o.queryFn(
          `INSERT INTO sso_launch_nonce (nonce, expires_at)
         VALUES ($1, to_timestamp($2))
         ON CONFLICT (nonce) DO NOTHING
         RETURNING nonce`,
          [claims.n, exp],
        );
        if (!consumed.rowCount) return refuse(request, reply, 401, "PLATFORM_SSO_TOKEN_REPLAYED", claims.n);
        await o.queryFn(`DELETE FROM sso_launch_nonce WHERE expires_at < now() - interval '1 hour'`);
      }

      // 5. Exact-username mapping; no fallback account.
      const user = await findUser(claims.u, claims, verified);
      if (!user) return refuse(request, reply, 403, "PLATFORM_SSO_NO_LOCAL_USER", claims.n);
      const roles = await findRoles(user.user_id, claims, verified);

      // 6. App hook (forensic step-up).
      if (o.onSession) await o.onSession({ user_id: user.user_id }, claims);

      // 7. App session (iss = aud = appId, ≤ 15 min) carrying the launch scope.
      const token = await o.auth.generateToken({
        user_id: user.user_id,
        user_type: user.user_type,
        roles,
        unit_id: user.unit_id,
        scopePaths: claims.j,
        postings: claims.postings,
        tenant: claims.t,
      });
      if (o.onIssued) await o.onIssued({ token, user, roles }, claims, verified);
      o.auth.setAuthCookie(reply, token);
      request.log.info({ event: "platform_sso", app: o.appId, jti: claims.n, u: claims.u, outcome: "OK" }, "platform SSO login");
      const responseUser = o.responseUser ? o.responseUser(user, roles, claims, verified) : { ...user, roles };
      return o.omitTokenInBody ? { user: responseUser } : { user: responseUser, token };
    },
  );
}
