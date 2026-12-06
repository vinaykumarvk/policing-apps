// KAVACH session routes (LLD FR-015 §2.3a; FR-008 §9.1; contract API-KAV-AUTH-001..003; auth-matrix AUTH-KAV-AUTH-*).
//   POST /api/v1/auth/platform-sso  {token, delegationToken} — public; the shared exchange (api-core) plus kavach checks:
//        1. j empty and persona != platform_admin → 403 SCOPE_NOT_RESOLVED
//        2. delegation token: EdDSA via the platform JWKS, aud = kavach, unexpired → else 401 DELEGATION_TOKEN_INVALID /
//           401 DELEGATION_TOKEN_EXPIRED / 403 DELEGATION_TOKEN_AUDIENCE (key source down → 503 PLATFORM_SSO_NOT_CONFIGURED)
//        3. delegation sub must equal the launch-token u → else 401 DELEGATION_SUBJECT_MISMATCH
//        4. single-use launch nonce (sso-nonce.ts) → replay 401 PLATFORM_SSO_TOKEN_REPLAYED
//        5. session cookie kavach_session (≤ 15 min, iss = aud = kavach) with j, postings, t and the delegation roles;
//           the raw delegation token stays in this process (delegation-store), keyed by the session jti — it is never
//           returned to the browser and never logged.
//   GET  /api/v1/auth/me      — protected (SR-OWN): SessionUser of the caller
//   POST /api/v1/auth/logout  — public, idempotent: revokes the session jti (shared deny-list, PPB-002; write failure →
//        503 AUTH_STATE_UNAVAILABLE), drops the stored delegation token, clears
//        the cookie.
import type { FastifyError, FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  PlatformTokenError,
  verifyDelegationForExchange,
  type JwksResolver,
  type LaunchClaims,
  type VerifiedPrincipal,
} from "@policing-platform/authz";
import { registerPlatformSsoRoute, sendAuthStateUnavailable, sendError, type PlatformSsoUser } from "@puda/api-core";
import type { DelegationStore } from "../auth/delegation-store";
import type { RevocationStore } from "../auth/revocation-store";
import { KavachHttpError, principalFromSession } from "../auth/principal";
import { sessionTokenOf, type KavachSession } from "../auth/session";
import { consumeLaunchNonce } from "../auth/sso-nonce";

/** Launch persona of platform administrators (contract kavachPlatformSso: session without data scope). */
export const PLATFORM_ADMIN_PERSONA = "platform_admin";
const KAVACH_USER_TYPE = "PLATFORM_USER";

export interface KavachAuthRouteDeps {
  session: KavachSession;
  /** PPB-002 shared logout deny-list (kavach.session_revocation) */
  revocations: RevocationStore;
  delegationStore: DelegationStore;
  jwks: JwksResolver | null;
  pool: Pool;
  now: () => Date;
  /** FR-012 delegation client `forget(username)` (cached app tokens are discarded on logout). */
  onLogout?: (username: string) => void;
}

interface VerifiedLaunch {
  delegation: VerifiedPrincipal;
  delegationToken: string;
  delegationExpMs: number;
}

const DELEGATION_STATUS: Record<string, number> = {
  DELEGATION_TOKEN_EXPIRED: 401,
  DELEGATION_TOKEN_AUDIENCE: 403,
  DELEGATION_TOKEN_INVALID: 401,
  PLATFORM_SSO_NOT_CONFIGURED: 503,
};
const DELEGATION_MESSAGE: Record<string, string> = {
  DELEGATION_TOKEN_EXPIRED: "Delegation token has expired",
  DELEGATION_TOKEN_AUDIENCE: "Delegation token is not for KAVACH",
  DELEGATION_TOKEN_INVALID: "Delegation token is invalid",
  PLATFORM_SSO_NOT_CONFIGURED: "Platform SSO is not enabled",
};

/** Delegation postings equal the launch postings (order-sensitive: both are minted from the same claims). */
function sameScope(dlg: VerifiedPrincipal, claims: Pick<LaunchClaims, "j" | "postings">): boolean {
  const key = (p: { path: string; rank: string | null; rank_level: number | null; additionalCharge?: boolean }) =>
    `${p.path}|${p.rank ?? ""}|${p.rank_level ?? ""}|${p.additionalCharge === true}`;
  return (
    // (the delegation jurisdiction lists every posting path; the launch j is the reduced union — compare postings)
    JSON.stringify(dlg.postings.map(key)) === JSON.stringify(claims.postings.map(key))
  );
}

function sessionUser(username: string, displayName: string | undefined, roles: string[], claims: Pick<LaunchClaims, "j" | "postings">) {
  return {
    userId: username,
    username,
    ...(displayName ? { displayName } : {}),
    roles,
    postings: claims.postings,
    scopePaths: claims.j,
  };
}

export async function registerKavachAuthRoutes(app: FastifyInstance, deps: KavachAuthRouteDeps): Promise<void> {
  await app.register(async (scope) => {
    // Mapped refusals keep their status and contract code (the shared handler turns every 5xx into INTERNAL_ERROR).
    scope.setErrorHandler((error: FastifyError, request, reply) => {
      if (error instanceof KavachHttpError) {
        const entry = { event: "platform_sso", app: "kavach", outcome: error.code };
        if (error.statusCode >= 500) request.log.warn(entry, "platform SSO refused");
        else request.log.info(entry, "platform SSO refused");
        return sendError(reply, error.statusCode, error.code, error.message);
      }
      // PPB-006: @fastify/rate-limit throws the errorResponseBuilder object (not an Error); rethrowing it reached the
      // client as that body with HTTP 200. Answer 429 RATE_LIMITED, as the domain apps do.
      if ((error as { statusCode?: number }).statusCode === 429) {
        request.log.info({ event: "platform_sso", app: "kavach", outcome: "RATE_LIMITED" }, "platform SSO refused");
        return sendError(reply, 429, "RATE_LIMITED", (error as { message?: string }).message || "Too many sign-in attempts");
      }
      throw error;
    });

    registerPlatformSsoRoute(scope, {
      appId: "kavach",
      auth: deps.session,
      queryFn: (text, params) => deps.pool.query(text, params),
      jwks: deps.jwks,
      bodyExtra: "delegationToken",
      omitTokenInBody: true, // cookie-only session: the 200 body is { user } (review M-2, contract amendment)
      now: deps.now,
      onVerified: async (claims, body): Promise<VerifiedLaunch> => {
        if (claims.j.length === 0 && claims.p !== PLATFORM_ADMIN_PERSONA) {
          throw new KavachHttpError(403, "SCOPE_NOT_RESOLVED", "No active posting: KAVACH needs a posting (or platform administrator)");
        }
        const delegationToken = String(body.delegationToken ?? "");
        let verified: { principal: VerifiedPrincipal; expMs: number };
        try {
          // jwks is non-null here: the shared route answers 503 before onVerified when it is null
          verified = await verifyDelegationForExchange(delegationToken, "kavach", deps.jwks as JwksResolver, deps.now());
        } catch (err) {
          const code = err instanceof PlatformTokenError && DELEGATION_STATUS[err.code] ? err.code : "DELEGATION_TOKEN_INVALID";
          throw new KavachHttpError(DELEGATION_STATUS[code], code, DELEGATION_MESSAGE[code]);
        }
        if (verified.principal.username !== claims.u) {
          throw new KavachHttpError(401, "DELEGATION_SUBJECT_MISMATCH", "Delegation token subject does not match the launch token");
        }
        // Security review M-1: both tokens are minted together at one launch from the same postings, so their scope must
        // be identical. A delegation token kept from an earlier launch (posting since changed) cannot be paired with a
        // newer launch token to combine old roles with new scope.
        if (!sameScope(verified.principal, claims)) {
          throw new KavachHttpError(401, "DELEGATION_TOKEN_INVALID", "Delegation token does not belong to this launch");
        }
        return { delegation: verified.principal, delegationToken, delegationExpMs: verified.expMs };
      },
      consumeNonce: (claims) => consumeLaunchNonce(deps.pool, claims),
      // KAVACH has no local user table: the platform is the identity source (launch u/d, delegation roles).
      findUser: async (username, claims): Promise<PlatformSsoUser> => ({
        user_id: username,
        username,
        full_name: claims.d || null,
        user_type: KAVACH_USER_TYPE,
        unit_id: null,
      }),
      findRoles: async (_userId, _claims, verified) => [...(verified as VerifiedLaunch).delegation.roles],
      onIssued: async ({ token, user }, claims, verified) => {
        const v = verified as VerifiedLaunch;
        const session = await deps.session.verify(token);
        if (!session) throw new KavachHttpError(500, "INTERNAL_ERROR", "Session could not be issued");
        deps.delegationStore.put(session.payload.jti, {
          username: user.username,
          token: v.delegationToken,
          expMs: v.delegationExpMs,
          ...(claims.d ? { displayName: claims.d } : {}),
        });
      },
      responseUser: (user, roles, claims) => sessionUser(user.username, claims.d || undefined, roles, claims),
    });

    scope.get("/api/v1/auth/me", async (request) => {
      const principal = principalFromSession(request.authUser);
      if (!principal || !request.authUser) throw new KavachHttpError(401, "AUTHENTICATION_REQUIRED", "Missing authentication");
      const stored = deps.delegationStore.get(request.authUser.jti);
      return sessionUser(principal.username, stored?.displayName, principal.roles, {
        j: principal.scopePaths,
        postings: principal.postings,
      });
    });

    scope.post("/api/v1/auth/logout", async (request, reply) => {
      const token = sessionTokenOf(request);
      if (token) {
        const verified = await deps.session.verify(token);
        if (verified) {
          deps.delegationStore.delete(verified.payload.jti);
          // FR-012 §5.1: drop the cached per-app tokens of this officer (INT-PLATFORM-DELEGATION logout)
          deps.onLogout?.(verified.payload.userId);
          // PPB-002: the deny-list row is shared by every replica; if it cannot be written the logout is NOT
          // acknowledged (503 AUTH_STATE_UNAVAILABLE) — the cookie is still cleared on this browser
          try {
            await deps.revocations.revoke(verified.payload.jti, verified.expMs);
          } catch (err) {
            request.log.error({ err, event: "auth_state_unavailable" }, "logout could not record the revocation");
            deps.session.clearAuthCookie(reply);
            return sendAuthStateUnavailable(reply);
          }
        }
      }
      deps.session.clearAuthCookie(reply);
      return { ok: true };
    });
  });
}
