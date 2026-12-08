// Principal + scope helpers (SU-DELEGATION-TOKEN principalFromSession, SU-SCOPE-BINDER requireScope; LLD FR-004
// D-4.17 "this LLD consumes principalFromSession(request.authUser)", FR-008 §9.1, FR-011 "Principal and scope").
// The principal is derived only from the verified platform access token (ADR-006 P1-06, D-P1-4): roles = the token
// roles (platform_app_role, audience kavach), scopePaths = scope.nodes (the posting paths), postings and tenant as minted.
import type { FastifyRequest } from "fastify";
import type { AuthPayload } from "@puda/api-core";
import { isWithinScope, type PostingClaim } from "@policing-platform/authz";

export const PLATFORM_ADMIN_ROLE = "platform_administrator";

export interface KavachPrincipal {
  /** platform username (the KAVACH user id) */
  userId: string;
  username: string;
  roles: string[];
  scopePaths: string[];
  postings: PostingClaim[];
  /** highest rank_level over the postings (1 SHO … 7 DGP), null for analysts / administrators */
  rankLevel: number | null;
  isPlatformAdmin: boolean;
  tenant?: string;
}

/** 403 with a contract code; the kavach error handler sends `{error, message, statusCode}`. */
export class KavachHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "KavachHttpError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function principalFromSession(authUser: AuthPayload | undefined): KavachPrincipal | null {
  if (!authUser) return null;
  const postings = (authUser.postings ?? []) as PostingClaim[];
  const levels = postings.map((p) => p.rank_level).filter((l): l is NonNullable<typeof l> => typeof l === "number");
  // token scope.nodes (platformScope); svc_ci and other non-token principals carry scopePaths directly
  const scopePaths = authUser.platformScope ? authUser.platformScope.nodes : (authUser.scopePaths ?? []);
  return {
    userId: authUser.userId,
    username: authUser.username ?? authUser.userId,
    roles: [...authUser.roles],
    scopePaths: [...scopePaths],
    postings,
    rankLevel: levels.length > 0 ? Math.max(...levels) : null,
    isPlatformAdmin: authUser.roles.includes(PLATFORM_ADMIN_ROLE),
    ...(authUser.platformScope ? { tenant: authUser.platformScope.tenant } : authUser.tenant !== undefined ? { tenant: authUser.tenant } : {}),
  };
}

/**
 * Data routes: the caller's scope paths, or 403 SCOPE_NOT_RESOLVED when the token carries none (platform administrators
 * and officers without an active posting get no CCTNS data — AT-FR008-05).
 */
export function requireScope(request: FastifyRequest): string[] {
  const principal = principalFromSession(request.authUser);
  if (!principal) throw new KavachHttpError(401, "AUTHENTICATION_REQUIRED", "Missing authentication");
  if (principal.scopePaths.length === 0) {
    throw new KavachHttpError(403, "SCOPE_NOT_RESOLVED", "No active posting: no data scope");
  }
  return principal.scopePaths;
}

/** A requested node/area must lie inside the caller's scope, else 403 OUT_OF_SCOPE (never widened, AT-FR008-08). */
export function assertWithinScope(path: string, scope: readonly string[]): void {
  if (!isWithinScope(path, [...scope])) throw new KavachHttpError(403, "OUT_OF_SCOPE", "Requested area is outside your jurisdiction");
}
