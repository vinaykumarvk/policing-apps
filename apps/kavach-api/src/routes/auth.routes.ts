// KAVACH identity route (contract API-KAV-AUTH-002; auth-matrix AUTH-KAV-AUTH-*; ADR-006 P1-06).
//   GET /api/v1/auth/me — protected (SR-OWN): the caller as carried by the verified platform access token (roles,
//       postings, scope paths). No database or credential lookup.
// Sign-in, token refresh and logout are platform-api's (D-P1-3): kavach-api has no exchange, cookie or logout route.
import type { FastifyError, FastifyInstance } from "fastify";
import { sendError } from "@puda/api-core";
import type { DelegationStore } from "../auth/delegation-store";
import { KavachHttpError, principalFromSession } from "../auth/principal";

export interface KavachAuthRouteDeps {
  /** FR-012 delegation tokens held server-side, keyed by the platform session id (sid); `displayName` when known. */
  delegationStore: DelegationStore;
}

function sessionUser(username: string, displayName: string | undefined, roles: string[], scope: { scopePaths: string[]; postings: unknown[] }) {
  return {
    userId: username,
    username,
    ...(displayName ? { displayName } : {}),
    roles,
    postings: scope.postings,
    scopePaths: scope.scopePaths,
  };
}

export async function registerKavachAuthRoutes(app: FastifyInstance, deps: KavachAuthRouteDeps): Promise<void> {
  await app.register(async (scope) => {
    // Mapped refusals keep their status and contract code.
    scope.setErrorHandler((error: FastifyError, _request, reply) => {
      if (error instanceof KavachHttpError) return sendError(reply, error.statusCode, error.code, error.message);
      throw error;
    });

    scope.get("/api/v1/auth/me", async (request) => {
      const principal = principalFromSession(request.authUser);
      if (!principal || !request.authUser) throw new KavachHttpError(401, "AUTHENTICATION_REQUIRED", "Missing authentication");
      const sid = request.authUser.sid;
      const stored = sid ? deps.delegationStore.get(sid) : null;
      return sessionUser(principal.username, stored?.displayName, principal.roles, principal);
    });
  });
}
