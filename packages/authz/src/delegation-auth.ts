// SU-DELEGATION-TOKEN createDelegationAuth (Gate C att. 3 F-005; LLD FR-012 §4.10): dopams-api, forensic-api and
// social-media-api accept a platform delegation token (aud = the app, typ dlg+jwt, EdDSA) as a request credential ONLY
// on /api/v1/ai-outputs*. The hook runs BEFORE the app's session auth middleware:
//   - no bearer, or a bearer that is not a platform token → untouched (the session middleware decides);
//   - a platform delegation token outside the prefix → 403 DELEGATION_TOKEN_AUDIENCE;
//   - on the prefix: verifyDelegationToken(aud = app) → DELEGATION_TOKEN_INVALID / _EXPIRED (401) / _AUDIENCE (403),
//     JWKS unobtainable → 503 PLATFORM_SSO_NOT_CONFIGURED; then the local user by EXACT username (no fallback) →
//     403 PLATFORM_SSO_NO_LOCAL_USER; else request.authUser (local id, claims' roles / j / postings) and
//     request.signoffPrincipal (source 'delegation', claims copied unchanged).
// The token is never logged (jti only). Structural Fastify types keep this package free of a fastify dependency.
import { decodeJwt, decodeProtectedHeader } from "jose";
import { ACCESS_TOKEN_TYP } from "./access-token";
import {
  DELEGATION_TOKEN_TYP,
  PLATFORM_TOKEN_ISSUER,
  PlatformTokenError,
  verifyDelegationToken,
  type Audience,
  type JwksResolver,
  type VerifiedPrincipal,
} from "./delegation";

export interface DelegationLocalUser {
  userId: string;
  userType: string;
  unitId: string | null;
}

export interface DelegationAuthOptions {
  jwks: JwksResolver | null;
  routePrefix: "/api/v1/ai-outputs";
  /** exact-username lookup of an ACTIVE local account; null → 403 PLATFORM_SSO_NO_LOCAL_USER */
  findLocalUser: (username: string) => Promise<DelegationLocalUser | null>;
  now?: () => Date;
  log?: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
}

interface HookRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  authUser?: unknown;
  authToken?: string;
  signoffPrincipal?: VerifiedPrincipal;
  signoffPrincipalSource?: "delegation";
}
interface HookReply {
  code(statusCode: number): HookReply;
  send(payload: unknown): unknown;
}

const STATUS: Record<string, number> = {
  DELEGATION_TOKEN_INVALID: 401,
  DELEGATION_TOKEN_EXPIRED: 401,
  DELEGATION_TOKEN_AUDIENCE: 403,
  PLATFORM_SSO_NO_LOCAL_USER: 403,
  PLATFORM_SSO_NOT_CONFIGURED: 503,
};
const MESSAGES: Record<string, string> = {
  DELEGATION_TOKEN_INVALID: "Delegation token is invalid",
  DELEGATION_TOKEN_EXPIRED: "Delegation token has expired",
  DELEGATION_TOKEN_AUDIENCE: "Delegation token is not valid for this resource",
  PLATFORM_SSO_NO_LOCAL_USER: "No local account for the platform user",
  PLATFORM_SSO_NOT_CONFIGURED: "Platform token verification is not configured",
};

function bearerOf(req: HookRequest): string | null {
  const h = req.headers.authorization;
  const v = Array.isArray(h) ? h[0] : h;
  if (typeof v !== "string" || !v.startsWith("Bearer ")) return null;
  const t = v.slice(7).trim();
  return t.length > 0 ? t : null;
}

/**
 * A platform-issued delegation token (by header typ or issuer), judged WITHOUT verification — routing only. A platform
 * access token (typ at+jwt, ADR-006 D-P1-2) is not one: it is left to the domain's access-token middleware.
 */
export function looksLikeDelegationToken(token: string): boolean {
  try {
    const typ = decodeProtectedHeader(token).typ;
    if (typ === DELEGATION_TOKEN_TYP) return true;
    if (typ === ACCESS_TOKEN_TYP) return false;
  } catch {
    return false;
  }
  try {
    const p = decodeJwt(token);
    return p.iss === PLATFORM_TOKEN_ISSUER;
  } catch {
    return false;
  }
}

function underPrefix(url: string, prefix: string): boolean {
  const path = url.split("?")[0];
  return path === prefix || path.startsWith(prefix + "/");
}

export function createDelegationAuth(app: Exclude<Audience, "kavach">, opts: DelegationAuthOptions) {
  const now = opts.now ?? (() => new Date());
  const refuse = (reply: HookReply, code: string) =>
    reply.code(STATUS[code] ?? 401).send({ error: code, message: MESSAGES[code] ?? code, statusCode: STATUS[code] ?? 401 });

  return async function delegationAuthHook(req: HookRequest, reply: HookReply): Promise<unknown> {
    const token = bearerOf(req);
    if (!token || !looksLikeDelegationToken(token)) return undefined;
    if (!underPrefix(req.url, opts.routePrefix)) return refuse(reply, "DELEGATION_TOKEN_AUDIENCE");
    if (!opts.jwks) return refuse(reply, "PLATFORM_SSO_NOT_CONFIGURED");
    let principal: VerifiedPrincipal;
    try {
      principal = await verifyDelegationToken(token, app, opts.jwks, now());
    } catch (err) {
      const code = err instanceof PlatformTokenError ? err.code : "DELEGATION_TOKEN_INVALID";
      opts.log?.warn({ event: "delegation_refused", app, code }, "delegation token refused");
      return refuse(reply, code);
    }
    const local = await opts.findLocalUser(principal.username);
    if (!local) {
      opts.log?.warn({ event: "delegation_refused", app, code: "PLATFORM_SSO_NO_LOCAL_USER", jti: principal.jti }, "delegation token refused");
      return refuse(reply, "PLATFORM_SSO_NO_LOCAL_USER");
    }
    req.authUser = {
      userId: local.userId,
      userType: local.userType,
      roles: [...principal.roles],
      jti: principal.jti ?? "",
      unitId: local.unitId,
      scopePaths: [...principal.scopePaths],
      postings: principal.postings.map((p) => ({ ...p })),
    };
    req.signoffPrincipal = principal;
    req.signoffPrincipalSource = "delegation";
    opts.log?.info({ event: "delegation_accepted", app, jti: principal.jti }, "delegation token accepted");
    return undefined;
  };
}
