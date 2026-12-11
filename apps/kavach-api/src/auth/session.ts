// KAVACH request authentication (ADR-006 Phase 1, P1-06; decisions D-P1-1..D-P1-4 in docs/spec/adr006-p1/decisions.md).
// kavach-api accepts ONLY a platform access token (typ at+jwt, EdDSA, iss platform, aud = kavach, lifetime 300 s),
// verified by the shared createPlatformTokenAuth: `Authorization: Bearer` first, else the cookie pp_at_kavach. It never
// mints a token, never sets a cookie and keeps no deny-list: sign-in, refresh and logout belong to platform-api (D-P1-3).
//
// Order on every protected route (onRequest):
//   1. FR-013 §6.1: the svc_ci CI token, only as a Bearer header on the svc_ci evaluation routes (ci-principal.ts);
//   2. FR-012 §4 / TS-FR012-INT-02: a platform delegation token (dlg+jwt, any audience) → 403 DELEGATION_TOKEN_AUDIENCE
//      on every protected route, /api/v1/ai-outputs* included (auth-matrix delegated_officer = deny on kavach-api rows);
//   3. platform access token → else 401 {error:{code,message}} with TOKEN_MISSING | TOKEN_EXPIRED | TOKEN_INVALID |
//      TOKEN_AUDIENCE | TOKEN_TYPE (the UI refreshes once on TOKEN_EXPIRED, D-P1-3).
// Roles and data scope come from the token only (D-P1-4): roles = platform_app_role(audience kavach), scopePaths =
// scope.nodes (the posting paths), postings and tenant as minted. KAVACH keeps no actor table: the KAVACH user id is
// the platform username (preferred_username), as before.
// THR-FR008-SCOPE-LATENCY: a posting change reaches kavach-api within the 300 s token lifetime (plus the 30 s clock
// tolerance); the clock is injectable so the bound is testable with a fake clock.
import "@fastify/cookie"; // request.cookies typings (the plugin is registered by api-core createApp)
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { decodeProtectedHeader } from "jose";
import { createPlatformTokenAuth, sendError, type AuthPayload, type PlatformTokenErrorCode, type QueryFn } from "@puda/api-core";
import type { AccessTokenClaims, JwksResolver } from "@policing-platform/authz";
import { ciPrincipalOf } from "../evaluation/ci-principal";

export const KAVACH_APP_ID = "kavach";
/** userType of every platform principal on kavach-api (route code reads AuthPayload.userType). */
export const KAVACH_USER_TYPE = "PLATFORM_USER";
/**
 * Routes reachable without a platform token (auth-matrix: public). The cctns.fir.v1 Pub/Sub push route (mounted only
 * with EVENT_TRANSPORT=pubsub; ADR-006 D-P4-2) authenticates the Google OIDC push token itself (R-P4-5), and so does
 * the Cloud Scheduler outbox sweep (POST /internal/outbox/sweep, ADR-006 D-P4-4; INTERNAL_OIDC_AUDIENCE).
 */
export const PUBLIC_ROUTES: readonly string[] = ["/health", "/ready", "/internal/pubsub/cctns.fir.v1", "/internal/outbox/sweep"];
/** FR-012 / TS-FR012-INT-02: a delegation token presented here is refused with 403 DELEGATION_TOKEN_AUDIENCE. */
export const AI_OUTPUTS_PREFIX = "/api/v1/ai-outputs"; // asserted explicitly by TS-FR012-INT-02

const REFUSAL_MESSAGES: Record<PlatformTokenErrorCode, string> = {
  TOKEN_MISSING: "A platform access token is required",
  TOKEN_EXPIRED: "The platform access token has expired",
  TOKEN_INVALID: "The platform access token is invalid",
  TOKEN_AUDIENCE: "The platform access token is not issued for KAVACH",
  TOKEN_TYPE: "The credential is not a platform access token",
};

// KAVACH has no actor directory: the verifier is used only for authenticate(), whose path never queries a database.
const noActorDb: QueryFn = async () => ({ rows: [], rowCount: 0 });

export type KavachTokenAuth = ReturnType<typeof createKavachTokenAuth>;

/** createPlatformTokenAuth for audience kavach. NODE_ENV=production without a JWKS throws (the api refuses to start). */
export function createKavachTokenAuth(opts: { jwks: JwksResolver | null | undefined; now?: () => Date; nodeEnv?: string }) {
  return createPlatformTokenAuth({
    audience: KAVACH_APP_ID,
    jwks: opts.jwks,
    queryFn: noActorDb,
    publicRoutes: [...PUBLIC_ROUTES],
    upsertActor: async (actor) => ({ userId: actor.username, userType: KAVACH_USER_TYPE }),
    ...(opts.nodeEnv !== undefined ? { nodeEnv: opts.nodeEnv } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
}

/** The verified token as the AuthPayload route code reads (userId = platform username, scopePaths = scope.nodes). */
export function authPayloadFromToken(claims: AccessTokenClaims): AuthPayload {
  const payload: AuthPayload = {
    userId: claims.preferred_username,
    username: claims.preferred_username,
    userType: KAVACH_USER_TYPE,
    roles: [...claims.roles],
    jti: claims.jti,
    unitId: null,
    scopePaths: [...claims.scope.nodes],
    postings: claims.postings.map((p) => ({ ...p })),
    tenant: claims.scope.tenant,
    platformScope: { tenant: claims.scope.tenant, nodes: [...claims.scope.nodes] },
    sid: claims.sid,
  };
  if (typeof claims.stepup_at === "number") payload.stepupAt = claims.stepup_at;
  return payload;
}

/** The raw credential of the request: Bearer header, else the pp_at_kavach cookie. */
function presentedToken(request: FastifyRequest, cookieName: string): string | null {
  const header = request.headers.authorization;
  const m = typeof header === "string" ? /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header) : null;
  if (m) return m[1];
  return (request.cookies as Record<string, string | undefined> | undefined)?.[cookieName] || null;
}

/** A platform delegation token (protected header typ dlg+jwt), whatever its audience or signature. */
export function isDelegationToken(token: string): boolean {
  try {
    return decodeProtectedHeader(token).typ === "dlg+jwt";
  } catch {
    return false;
  }
}

/** onRequest hook: every route except PUBLIC_ROUTES needs the svc_ci CI token (its routes) or a platform access token. */
export function registerKavachAuth(app: FastifyInstance, auth: KavachTokenAuth): void {
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    const path = request.url.split("?")[0];
    if (PUBLIC_ROUTES.includes(path)) return;
    const ci = ciPrincipalOf(request);
    if (ci) {
      request.authUser = ci;
      return;
    }
    const raw = presentedToken(request, auth.cookieName);
    if (raw && isDelegationToken(raw)) {
      return sendError(reply, 403, "DELEGATION_TOKEN_AUDIENCE", "Delegation tokens are not accepted by KAVACH");
    }
    const result = await auth.authenticate(request);
    if (!result.ok) {
      return reply
        .code(401)
        .header("WWW-Authenticate", result.code === "TOKEN_MISSING" ? "Bearer" : 'Bearer error="invalid_token"')
        .send({ error: { code: result.code, message: REFUSAL_MESSAGES[result.code] } });
    }
    request.authUser = authPayloadFromToken(result.claims);
    request.authToken = result.token;
  });
}
