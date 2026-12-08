// Domain access issuer (ADR-006 Phase 1, P1-03; decisions D-P1-2, D-P1-3, D-P1-5 in docs/spec/adr006-p1/decisions.md).
//
//   POST    /api/v1/platform/auth/token  {audience}
//     401 AUTH_REQUIRED          no platform session, or its sid is unknown / revoked (D-P1-3)
//     400 AUDIENCE_UNKNOWN       audience is not one of the six service ids of D-P1-1
//     403 AUDIENCE_NOT_ENTITLED  the user holds no platform_app_role for that audience (D-P1-4)
//     200 {audience, expires_at} + Set-Cookie pp_at_<audience>=<at+jwt>; HttpOnly; SameSite=Strict; Path=/;
//         Max-Age=300 [; Secure in production] [; Domain=PLATFORM_COOKIE_DOMAIN when set]  (D-P1-2)
//         The token itself is never in a response body. roles = platform_app_role for the audience; stepup_at is set
//         only while the session's reverified_at is within 15 minutes (D-P1-5).
//   POST    /api/v1/platform/auth/logout
//     Revokes the session's sid and clears the platform cookie and every pp_at_* cookie (same Domain/Path as set).
//   OPTIONS on both paths: CORS preflight.
//   GET     /api/v1/platform/auth/login-redirect?return_to=<url>
//     200 {return_to} when the url's origin is listed in PLATFORM_APP_ORIGINS, otherwise 400 RETURN_TO_NOT_ALLOWED.
//
// CORS: credentials are allowed only for an Origin that exactly equals one entry of PLATFORM_APP_ORIGINS; any other
// origin gets no CORS headers at all. The allowlist never contains a pattern and the response always echoes the one
// matched origin. The token endpoint takes application/json only, so a cross-origin caller always needs a preflight.
import {
  ACCESS_TOKEN_AUDIENCES,
  ACCESS_TOKEN_TTL_SECONDS,
  ConfigError,
  accessTokenCookieName,
  isAccessTokenAudience,
  mintAccessToken,
  resolveScopePaths,
  type PlatformSigningKey,
  type PostingClaim,
} from "../../../../packages/authz/src";
import type { AppRoleStore } from "./app-role-store";
import type { PlatformUser } from "./identity";
import type { PlatformSessionRecord, SessionStore } from "./session-store";

export const TOKEN_PATH = "/api/v1/platform/auth/token";
export const LOGOUT_PATH = "/api/v1/platform/auth/logout";
export const LOGIN_REDIRECT_PATH = "/api/v1/platform/auth/login-redirect";
/** D-P1-5: a TOTP re-verification makes tokens carry stepup_at for this long. */
export const STEPUP_WINDOW_SECONDS = 15 * 60;
const CORS_PATHS = new Set([TOKEN_PATH, LOGOUT_PATH]);
const CORS_PREFLIGHT_MAX_AGE_SECONDS = 600;
const COOKIE_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

// ---------------------------------------------------------------- configuration from the environment

/**
 * PLATFORM_APP_ORIGINS: comma-separated exact origins (scheme://host[:port], no path, no trailing slash), e.g.
 * "https://police-dopams.example.org,https://police-forensic.example.org". Unset or empty -> no origin is allowed.
 * A wildcard, a path, a non-http(s) scheme or any other malformed entry throws ConfigError("PLATFORM_APP_ORIGINS"):
 * the process refuses to start rather than run with a looser allowlist than configured.
 */
export function parseAppOrigins(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const origins: string[] = [];
  for (const entry of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (entry.includes("*")) throw new ConfigError("PLATFORM_APP_ORIGINS");
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new ConfigError("PLATFORM_APP_ORIGINS");
    }
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== entry) {
      throw new ConfigError("PLATFORM_APP_ORIGINS");
    }
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  return origins;
}

/** PLATFORM_COOKIE_DOMAIN: a bare host name (optionally with a leading dot). Unset or empty -> host-only cookies. */
export function parseCookieDomain(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = raw.trim();
  if (!/^\.?[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*$/.test(value)) {
    throw new ConfigError("PLATFORM_COOKIE_DOMAIN");
  }
  return value;
}

/** The issuer settings read from the environment (gateway-env.ts passes them to the gateway). */
export function tokenIssuerEnv(env: NodeJS.ProcessEnv): { appOrigins: string[]; cookieDomain?: string } {
  const cookieDomain = parseCookieDomain(env.PLATFORM_COOKIE_DOMAIN);
  return { appOrigins: parseAppOrigins(env.PLATFORM_APP_ORIGINS), ...(cookieDomain ? { cookieDomain } : {}) };
}

/** GET /auth/login-redirect helper: the normalised return_to when its origin is allowlisted, else null. */
export function validateReturnTo(raw: string | null | undefined, appOrigins: readonly string[]): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  return appOrigins.includes(url.origin) ? url.toString() : null;
}

// ---------------------------------------------------------------- cookies

export interface CookieSettings {
  secure: boolean;
  domain?: string;
}

function accessCookie(name: string, value: string, maxAge: number, settings: CookieSettings): string {
  const attrs = [`${name}=${value}`, "HttpOnly", "SameSite=Strict", "Path=/", `Max-Age=${maxAge}`];
  if (settings.secure) attrs.push("Secure");
  if (settings.domain) attrs.push(`Domain=${settings.domain}`);
  return attrs.join("; ");
}

/** D-P1-2 Set-Cookie value for a freshly minted access token. */
export function accessTokenSetCookie(audience: string, token: string, settings: CookieSettings): string {
  return accessCookie(accessTokenCookieName(audience), token, ACCESS_TOKEN_TTL_SECONDS, settings);
}

/** Clearing Set-Cookie for an access-token cookie: same name, Domain and Path as when it was set, Max-Age=0. */
export function accessTokenClearCookie(name: string, settings: CookieSettings): string {
  return accessCookie(name, "", 0, settings);
}

/** Every pp_at_* cookie to clear at logout: the six audiences plus any other pp_at_* name the browser sent. */
export function accessCookieNamesToClear(cookieHeader: string | null): string[] {
  const names = new Set<string>(ACCESS_TOKEN_AUDIENCES.map((aud) => accessTokenCookieName(aud)));
  for (const part of (cookieHeader ?? "").split(";")) {
    const name = part.split("=")[0]?.trim() ?? "";
    if (name.startsWith("pp_at_") && COOKIE_NAME_RE.test(name)) names.add(name);
  }
  return [...names];
}

// ---------------------------------------------------------------- CORS

function corsHeadersFor(request: Request, appOrigins: readonly string[]): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!origin || !appOrigins.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
  };
}

// ---------------------------------------------------------------- router

export interface TokenSession {
  user: PlatformUser;
  record: PlatformSessionRecord;
}

export interface TokenRouterOptions {
  sessionStore: SessionStore;
  /** The live session behind the request's platform cookie (signature + store + active user), or null. */
  liveSession: (request: Request) => Promise<TokenSession | null>;
  /** The sid in the request's platform cookie when its signature is valid (store not consulted), or null. */
  cookieSessionId: (request: Request) => Promise<string | null>;
  /** The Set-Cookie value that clears the platform session cookie. */
  clearPlatformCookie: string;
  /** Active postings of the user at `now` (FR-008 PostingClaim shape). */
  postingsFor: (user: PlatformUser) => Promise<PostingClaim[]>;
  appRoleStore?: AppRoleStore;
  signingKey?: PlatformSigningKey;
  appOrigins: readonly string[];
  cookies: CookieSettings;
  now: () => Date;
}

export interface TokenRouter {
  /** Handles the token, logout and login-redirect paths (including CORS preflight); null for any other path. */
  handle: (request: Request) => Promise<Response | null>;
}

export function createTokenRouter(options: TokenRouterOptions): TokenRouter {
  const respond = (request: Request, status: number, body: unknown, extra?: Headers): Response => {
    const headers = new Headers(extra);
    headers.set("content-type", "application/json");
    headers.set("cache-control", "no-store");
    headers.append("vary", "Origin");
    for (const [k, v] of Object.entries(corsHeadersFor(request, options.appOrigins))) headers.set(k, v);
    return new Response(JSON.stringify(body), { status, headers });
  };

  const preflight = (request: Request): Response => {
    const headers = new Headers({ vary: "Origin" });
    const cors = corsHeadersFor(request, options.appOrigins);
    if (Object.keys(cors).length > 0) {
      for (const [k, v] of Object.entries(cors)) headers.set(k, v);
      headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
      headers.set("Access-Control-Allow-Headers", "content-type");
      headers.set("Access-Control-Max-Age", String(CORS_PREFLIGHT_MAX_AGE_SECONDS));
    }
    return new Response(null, { status: 204, headers });
  };

  const issue = async (request: Request): Promise<Response> => {
    const session = await options.liveSession(request).catch(() => null);
    if (!session) return respond(request, 401, { error: { code: "AUTH_REQUIRED" } });

    const contentType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    let body: unknown = null;
    if (contentType === "application/json") {
      body = await request.json().catch(() => null);
    }
    const audience = body && typeof body === "object" ? (body as { audience?: unknown }).audience : undefined;
    if (!isAccessTokenAudience(audience)) return respond(request, 400, { error: { code: "AUDIENCE_UNKNOWN" } });

    const roles = options.appRoleStore ? await options.appRoleStore.listRolesFor(session.user.userId, audience) : [];
    if (roles.length === 0) return respond(request, 403, { error: { code: "AUDIENCE_NOT_ENTITLED" } });
    if (!options.signingKey) return respond(request, 503, { error: { code: "TOKEN_ISSUER_NOT_CONFIGURED" } });

    const current = options.now();
    const nowSeconds = Math.floor(current.getTime() / 1000);
    const postings = await options.postingsFor(session.user);
    const reverifiedAt = session.record.reverifiedAt;
    const reverifiedSeconds = reverifiedAt ? Math.floor(reverifiedAt.getTime() / 1000) : null;
    const stepUp =
      reverifiedSeconds !== null && reverifiedSeconds <= nowSeconds && nowSeconds - reverifiedSeconds <= STEPUP_WINDOW_SECONDS
        ? { stepup_at: reverifiedSeconds }
        : {};
    const minted = await mintAccessToken(
      options.signingKey,
      {
        aud: audience,
        sub: session.user.userId,
        preferred_username: session.user.username,
        roles,
        scope: { tenant: session.user.tenantId, nodes: resolveScopePaths(postings) },
        postings,
        sid: session.record.sid,
        auth_time: Math.min(Math.floor(session.record.createdAt.getTime() / 1000), nowSeconds),
        ...stepUp,
      },
      current,
    );
    await options.sessionStore.touch(session.record.sid, current);
    const headers = new Headers();
    headers.append("set-cookie", accessTokenSetCookie(audience, minted.token, options.cookies));
    return respond(request, 200, { audience, expires_at: new Date(minted.exp * 1000).toISOString() }, headers);
  };

  const logout = async (request: Request): Promise<Response> => {
    const sid = await options.cookieSessionId(request).catch(() => null);
    if (sid) await options.sessionStore.revoke(sid, options.now());
    const headers = new Headers();
    headers.append("set-cookie", options.clearPlatformCookie);
    for (const name of accessCookieNamesToClear(request.headers.get("cookie"))) {
      headers.append("set-cookie", accessTokenClearCookie(name, options.cookies));
    }
    return respond(request, 200, { ok: true }, headers);
  };

  const handle = async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (CORS_PATHS.has(url.pathname) && request.method === "OPTIONS") return preflight(request);
    if (url.pathname === TOKEN_PATH && request.method === "POST") return issue(request);
    if (url.pathname === LOGOUT_PATH && request.method === "POST") return logout(request);
    if (url.pathname === LOGIN_REDIRECT_PATH && request.method === "GET") {
      const returnTo = validateReturnTo(url.searchParams.get("return_to"), options.appOrigins);
      return returnTo
        ? respond(request, 200, { return_to: returnTo })
        : respond(request, 400, { error: { code: "RETURN_TO_NOT_ALLOWED" } });
    }
    return null;
  };

  return { handle };
}
