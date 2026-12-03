// KAVACH app session (LLD FR-015 D-6, §2.3a; FR-008 §9.1, D-10; auth-matrix AUTH-KAV-AUTH-*).
//   - HS256 with the service's own JWT_SECRET; iss = aud = "kavach"; lifetime JWT_EXPIRES_IN (default 15 min, never
//     more than 900 s); carries the launch-token scope (scopePaths = j, postings, tenant = t) and the roles of the
//     verified aud=kavach delegation token.
//   - Delivered ONLY as the httpOnly cookie `kavach_session` (Secure in production, SameSite=Strict, Max-Age = the
//     same seconds). kavach-ui never stores a token (same-origin /kavach/api proxy, AM-P05-M2); API clients may send
//     the session token as a Bearer header.
//   - The kavach DB has no session tables, so revocation (logout) is an in-process jti deny-list held until the
//     token's own exp (≤ 15 min) — the same lifetime and replica caveat as the delegation store (operator O-8).
// The clock is injectable so the posting-change latency (THR-FR008-SCOPE-LATENCY) is testable with a fake clock.
import { randomBytes, randomUUID } from "node:crypto";
import "@fastify/cookie"; // request.cookies / reply.setCookie typings (the plugin is registered by api-core createApp)
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SignJWT, decodeProtectedHeader, jwtVerify } from "jose";
import { sendError, sessionLifetimeSeconds, type AuthPayload } from "@puda/api-core";
import { ciPrincipalOf } from "../evaluation/ci-principal";

export const KAVACH_APP_ID = "kavach";
export const SESSION_COOKIE = "kavach_session";
/** Routes reachable without a session (auth-matrix: public). */
export const PUBLIC_ROUTES: readonly string[] = ["/health", "/ready", "/api/v1/auth/platform-sso", "/api/v1/auth/logout"];
/** FR-012 / TS-FR012-INT-02: a delegation token presented here is refused with 403 DELEGATION_TOKEN_AUDIENCE. */
export const AI_OUTPUTS_PREFIX = "/api/v1/ai-outputs"; // asserted explicitly by TS-FR012-INT-02

export interface SessionUserInput {
  user_id: string;
  user_type: string;
  roles: string[];
  unit_id?: string | null;
  scopePaths?: string[];
  postings?: AuthPayload["postings"];
  tenant?: string;
}

export interface VerifiedSession {
  payload: AuthPayload;
  expMs: number;
}

export interface KavachSession {
  generateToken(user: SessionUserInput): Promise<string>;
  verify(token: string): Promise<VerifiedSession | null>;
  setAuthCookie(reply: FastifyReply, token: string): void;
  clearAuthCookie(reply: FastifyReply): void;
  revoke(jti: string, expMs: number): void;
  isRevoked(jti: string): boolean;
  lifetimeSeconds(): number;
}

/** Fail closed (security review L-2): only NODE_ENV development / test relax the secret and cookie rules. */
export function isDevOrTest(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "development" || env.NODE_ENV === "test";
}

/** Minimum HS256 key length outside development/test (security review L-3). */
export const MIN_JWT_SECRET_BYTES = 32;

/**
 * JWT_SECRET; required (≥ 32 bytes) unless NODE_ENV is development or test, where an unset secret gets a random
 * per-process key (no shared dev default).
 */
export function sessionSecretFrom(env: NodeJS.ProcessEnv = process.env): Uint8Array {
  const secret = env.JWT_SECRET;
  if (!secret) {
    if (!isDevOrTest(env)) throw new Error("FATAL: JWT_SECRET must be set unless NODE_ENV is development or test");
    return randomBytes(32);
  }
  const bytes = new TextEncoder().encode(secret);
  if (!isDevOrTest(env) && bytes.length < MIN_JWT_SECRET_BYTES) throw new Error("FATAL: JWT_SECRET must be at least 32 bytes");
  return bytes;
}

/**
 * Cookie path: kavach-ui and its API live under /kavach/ on the shared origin (LLD FR-007 §3.3: /kavach/ → kavach-ui,
 * /kavach/api/ → kavach-api), so the session cookie is never sent to platform-web, platform-api or /domains
 * (security review L-1).
 */
export const SESSION_COOKIE_PATH = "/kavach/";

export function createKavachSession(
  opts: { secret?: Uint8Array; now?: () => Date; secureCookies?: boolean } = {},
): KavachSession {
  const key = opts.secret ?? sessionSecretFrom();
  const now = opts.now ?? (() => new Date());
  const secure = opts.secureCookies ?? !isDevOrTest();
  const revoked = new Map<string, number>(); // jti → expMs

  const pruneRevoked = () => {
    const t = now().getTime();
    for (const [jti, exp] of revoked) if (exp <= t) revoked.delete(jti);
  };

  return {
    lifetimeSeconds: () => sessionLifetimeSeconds(),
    async generateToken(user) {
      const iat = Math.floor(now().getTime() / 1000);
      const claims: Record<string, unknown> = {
        userId: user.user_id,
        userType: user.user_type,
        roles: [...user.roles],
        unitId: user.unit_id ?? null,
        scopePaths: [...(user.scopePaths ?? [])],
        postings: (user.postings ?? []).map((p) => ({ ...p })),
      };
      if (user.tenant !== undefined) claims.tenant = user.tenant;
      return new SignJWT(claims)
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setIssuer(KAVACH_APP_ID)
        .setAudience(KAVACH_APP_ID)
        .setIssuedAt(iat)
        .setExpirationTime(iat + sessionLifetimeSeconds())
        .setJti(randomUUID())
        .sign(key);
    },
    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, key, {
          algorithms: ["HS256"],
          issuer: KAVACH_APP_ID,
          audience: KAVACH_APP_ID,
          currentDate: now(),
          requiredClaims: ["exp", "iat", "jti"],
        });
        if (typeof payload.userId !== "string" || !payload.userId || typeof payload.userType !== "string") return null;
        if (typeof payload.exp !== "number" || typeof payload.iat !== "number") return null;
        if (payload.exp - payload.iat > 900) return null; // never honour a session longer than 15 min (ADR-K9)
        const p: AuthPayload = {
          userId: payload.userId,
          userType: payload.userType,
          roles: Array.isArray(payload.roles) ? (payload.roles as string[]) : [],
          jti: String(payload.jti),
          unitId: typeof payload.unitId === "string" ? payload.unitId : null,
          scopePaths: Array.isArray(payload.scopePaths) ? (payload.scopePaths as string[]) : [],
          postings: Array.isArray(payload.postings) ? (payload.postings as AuthPayload["postings"]) : [],
        };
        if (typeof payload.tenant === "string") p.tenant = payload.tenant;
        return { payload: p, expMs: payload.exp * 1000 };
      } catch {
        return null;
      }
    },
    setAuthCookie(reply, token) {
      reply.setCookie(SESSION_COOKIE, token, {
        httpOnly: true,
        secure,
        sameSite: "strict",
        path: SESSION_COOKIE_PATH,
        maxAge: sessionLifetimeSeconds(),
      });
    },
    clearAuthCookie(reply) {
      reply.clearCookie(SESSION_COOKIE, { path: SESSION_COOKIE_PATH, httpOnly: true, secure, sameSite: "strict" });
    },
    revoke(jti, expMs) {
      pruneRevoked();
      if (jti) revoked.set(jti, expMs);
    },
    isRevoked(jti) {
      const exp = revoked.get(jti);
      if (exp === undefined) return false;
      if (exp <= now().getTime()) {
        revoked.delete(jti);
        return false;
      }
      return true;
    },
  };
}

/** Session token from the cookie, else from `Authorization: Bearer`. */
export function sessionTokenOf(request: FastifyRequest): string | null {
  const cookie = (request.cookies as Record<string, string | undefined> | undefined)?.[SESSION_COOKIE];
  if (cookie) return cookie;
  const header = request.headers.authorization;
  return header?.startsWith("Bearer ") ? header.slice(7) : null;
}

/** A platform delegation token (protected header typ dlg+jwt), whatever its audience or signature. */
export function isDelegationToken(token: string): boolean {
  try {
    return decodeProtectedHeader(token).typ === "dlg+jwt";
  } catch {
    return false;
  }
}

/**
 * onRequest hook: every route except PUBLIC_ROUTES needs a valid, unrevoked kavach session.
 *   no token → 401 AUTHENTICATION_REQUIRED; invalid/expired/wrong iss-aud → 401 INVALID_TOKEN; logged out → 401
 *   TOKEN_REVOKED. A platform delegation token presented to kavach-api (the delegated_officer principal; aud=kavach or
 *   any other) → 403 DELEGATION_TOKEN_AUDIENCE on every protected route, /api/v1/ai-outputs* included: kavach accepts
 *   only its own session (FR-012 §4 / TS-FR012-INT-02; auth-matrix delegated_officer = deny on kavach-api rows).
 */
export function registerKavachAuth(app: FastifyInstance, session: KavachSession): void {
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    const path = request.url.split("?")[0];
    if (PUBLIC_ROUTES.includes(path)) return;
    const token = sessionTokenOf(request);
    if (!token) return sendError(reply, 401, "AUTHENTICATION_REQUIRED", "Missing authentication");
    // FR-013 §6.1: the svc_ci CI token, accepted only as a Bearer header on the svc_ci-allowed evaluation routes
    const ci = ciPrincipalOf(request);
    if (ci) {
      request.authUser = ci;
      return;
    }
    const verified = await session.verify(token);
    if (!verified) {
      if (isDelegationToken(token)) {
        return sendError(reply, 403, "DELEGATION_TOKEN_AUDIENCE", "Delegation tokens are not accepted by KAVACH");
      }
      return sendError(reply, 401, "INVALID_TOKEN", "Token is invalid or expired");
    }
    if (session.isRevoked(verified.payload.jti)) return sendError(reply, 401, "TOKEN_REVOKED", "Token has been revoked");
    request.authUser = verified.payload;
    request.authToken = token;
  });
}
