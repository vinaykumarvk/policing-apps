// FR-015 WP-4 (CAV-008, AMB-21, AMB-27; FR-001 D-2): direct login is off unless AUTH_DIRECT_LOGIN=true AND NODE_ENV is
// development or test. The flag is read per request. With it off, every /api/v1/auth/* route except the four allowed
// ones answers 403 DIRECT_LOGIN_DISABLED before body parsing — password login, LDAP, OIDC, SAML, MFA and any route
// added later (D-7: a route-prefix hook, not per-route edits).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendError } from "../errors";

export const AUTH_ROUTE_PREFIX = "/api/v1/auth/";

/** The only /api/v1/auth/* routes reachable with direct login off. */
export const DIRECT_LOGIN_ALLOWED_ROUTES: readonly string[] = [
  "/api/v1/auth/platform-sso",
  "/api/v1/auth/config",
  "/api/v1/auth/me",
  "/api/v1/auth/logout",
];

export function isDirectLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AUTH_DIRECT_LOGIN === "true" && ["development", "test"].includes(env.NODE_ENV ?? "");
}

function pathOf(url: string): string {
  const q = url.indexOf("?");
  return q < 0 ? url : url.slice(0, q);
}

function isGated(path: string): boolean {
  const lower = path.toLowerCase();
  // Case-insensitive and trailing-slash tolerant: the gate must never be weaker than the router.
  if (!lower.startsWith(AUTH_ROUTE_PREFIX) && lower !== AUTH_ROUTE_PREFIX.slice(0, -1)) return false;
  const normalised = lower.replace(/\/+$/, "");
  return !DIRECT_LOGIN_ALLOWED_ROUTES.includes(normalised);
}

/** True when this request must be refused with DIRECT_LOGIN_DISABLED (flag off and a credential route). */
export function isDirectLoginBlocked(request: Pick<FastifyRequest, "url"> & { routeOptions?: { url?: string } }): boolean {
  if (isDirectLoginEnabled()) return false;
  // Both the raw path and the matched route pattern are checked, so percent-encoding or router normalisation cannot
  // reach a credential route that the raw-path check would miss.
  let decoded = pathOf(request.url);
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    /* keep raw */
  }
  const candidates = [pathOf(request.url), decoded, request.routeOptions?.url].filter(
    (p): p is string => typeof p === "string" && p.length > 0,
  );
  return candidates.some(isGated);
}

/** Register before any auth route (each domain app.ts calls it right after the core plugins). */
export function registerDirectLoginGate(app: FastifyInstance): void {
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (isDirectLoginBlocked(request)) {
      sendError(reply, 403, "DIRECT_LOGIN_DISABLED", "Direct sign-in is disabled; use the platform sign-in.");
      return reply;
    }
  });
}
