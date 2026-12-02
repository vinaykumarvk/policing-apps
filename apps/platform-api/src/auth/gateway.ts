// Claims-issuer gateway: authenticates users (password + TOTP), maintains a
// signed session cookie, and injects freshly minted, server-verified platform
// claims into requests before they reach the platform app. The platform app
// itself stays unchanged — it continues to trust only the claims headers.
import {
  adminDecisionEvidence,
  callerCanManageUsers,
  handleAdminRoute,
  isAdminRoute,
  type AdminEvidenceReader,
  type AdminEvidenceSink,
} from "./admin-routes";
import { createSessionToken, matchTotpStep, verifyPassword, verifySessionToken } from "./crypto";
import { mintPlatformClaims, type IdentityAdminStore } from "./identity";
import { createLaunchRouter, isLaunchRoute } from "./launch-routes";
import { handleHierarchyRoute, isHierarchyRoute } from "./hierarchy-routes";
import { handlePostingRoute, matchPostingRoute } from "./posting-routes";
import { todayIst, type PostingStore } from "./posting-store";
import { handleMyScope, MY_SCOPE_PATH } from "./scope-routes";
import type { JWK } from "jose";
import type { PlatformClaims, PlatformSigningKey } from "../../../../packages/authz/src";

const SESSION_COOKIE = "platform_session";
const JWKS_PATH = "/api/v1/platform/.well-known/jwks.json";
const SESSION_TTL_SECONDS = 8 * 60 * 60;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCKOUT_MS = 5 * 60 * 1000;

export interface AuthGatewayOptions {
  store: IdentityAdminStore;
  sessionSecret: string;
  now?: () => Date;
  secureCookies?: boolean;
  evidenceSink?: AdminEvidenceSink;
  evidenceReader?: AdminEvidenceReader;
  /** Destination URLs for /domains/<app> launch handoffs, keyed by launch slug. */
  launchTargets?: Readonly<Record<string, string>>;
  /** Ed25519 signing key for launch tokens (PLATFORM_TOKEN_SIGNING_KEY; FR-015 WP-1). */
  signingKey?: PlatformSigningKey;
  /** Public JWKS served at /api/v1/platform/.well-known/jwks.json (current + at most one previous key). */
  jwks?: { keys: JWK[] };
  /** DEMO MODE ONLY: bypass per-app launch entitlement for any signed-in session. */
  demoAllowAllLaunches?: boolean;
  /**
   * AP hierarchy + postings (LLD FR-008 §7). When set, claims carry jurisdiction.paths / postings from the ACTIVE
   * postings at todayIst(now) (§7.1), and the hierarchy, posting and me/scope routes are served.
   */
  postingStore?: PostingStore;
}

export interface AuthGateway {
  /** Handles /api/v1/platform/auth/* and /api/v1/platform/admin/* requests. Returns null for other paths. */
  handleAuthRoute: (request: Request) => Promise<Response | null>;
  /** Handles /domains/<app> launch handoffs. Returns null for other paths. */
  handleLaunchRoute: (request: Request) => Promise<Response | null>;
  /** Returns claim headers for a valid session, or null. Never throws. */
  claimsHeadersFor: (request: Request) => Promise<Record<string, string> | null>;
}

interface FailureState {
  count: number;
  lockedUntilMs: number;
}

export function createAuthGateway(options: AuthGatewayOptions): AuthGateway {
  const now = options.now ?? (() => new Date());
  const secure = options.secureCookies ?? true;
  const failures = new Map<string, FailureState>();
  const launchRouter = createLaunchRouter({
    targets: options.launchTargets,
    evidenceSink: options.evidenceSink,
    signingKey: options.signingKey,
    demoAllowAllLaunches: options.demoAllowAllLaunches,
    now,
  });

  const readSession = async (request: Request) => {
    const cookie = parseCookie(request.headers.get("cookie"), SESSION_COOKIE);
    if (!cookie) {
      return null;
    }
    return verifySessionToken(cookie, options.sessionSecret, now().getTime());
  };

  const sessionUserFor = async (request: Request) => {
    const session = await readSession(request);
    if (!session) {
      return null;
    }
    const user = await options.store.getUserById(session.userId);
    if (!user || user.status !== "active") {
      return null;
    }
    return { session, user };
  };

  const mintFor = async (found: NonNullable<Awaited<ReturnType<typeof sessionUserFor>>>): Promise<PlatformClaims> => {
    const entitlements = await options.store.getEntitlements(found.user.userId);
    const current = now();
    const activePostings = options.postingStore
      ? await options.postingStore.activePostings(found.user.userId, todayIst(current))
      : undefined;
    return mintPlatformClaims({
      user: found.user,
      entitlements,
      sessionId: found.session.sessionId,
      mfaVerifiedAt: current.toISOString(),
      authMethod: found.session.authMethod,
      now: current,
      activePostings,
    });
  };

  const mintForSession = async (request: Request): Promise<PlatformClaims | null> => {
    const found = await sessionUserFor(request);
    return found ? mintFor(found) : null;
  };

  const handleAuthRoute = async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (url.pathname === JWKS_PATH) {
      // API-PLAT-010 platformGetJwks: public, public key members only (buildJwks strips everything else).
      if (request.method !== "GET" && request.method !== "HEAD") {
        return json(405, { error: { code: "METHOD_NOT_ALLOWED" } }, { allow: "GET, HEAD" });
      }
      if (!options.jwks) {
        return json(503, { error: { code: "PLATFORM_SSO_NOT_CONFIGURED" } });
      }
      return json(200, options.jwks, { "cache-control": "public, max-age=300" });
    }
    if (options.postingStore && (isHierarchyRoute(url.pathname) || url.pathname === MY_SCOPE_PATH)) {
      // AUTH-PLAT-001/002 (SR-NONE) and AUTH-PLAT-006 (SR-OWN): any valid platform session.
      const found = await sessionUserFor(request).catch(() => null);
      if (!found) {
        return json(401, { error: { code: "AUTH_REQUIRED" } });
      }
      const claims = await mintFor(found).catch(() => null);
      if (!claims) {
        return json(401, { error: { code: "CLAIMS_DENIED" } });
      }
      if (url.pathname === MY_SCOPE_PATH) {
        return request.method === "GET" ? handleMyScope(found.user, options.postingStore, now()) : null;
      }
      return handleHierarchyRoute(request, options.postingStore);
    }
    if (isAdminRoute(url.pathname)) {
      const claims = await mintForSession(request).catch(() => null);
      if (!claims || !callerCanManageUsers(claims)) {
        await options.evidenceSink?.append(
          adminDecisionEvidence({
            action: "platform.admin.access",
            outcome: "deny",
            reason: claims ? "USER_MANAGE_PERMISSION_REQUIRED" : "AUTH_REQUIRED",
            path: url.pathname,
            target: "admin-route",
            claims: claims ?? undefined,
            now: now(),
          }),
        );
        return claims
          ? json(403, { error: { code: "USER_MANAGE_PERMISSION_REQUIRED" } })
          : json(401, { error: { code: "AUTH_REQUIRED" } });
      }
      const adminContext = {
        store: options.store,
        claims,
        evidenceSink: options.evidenceSink,
        evidenceReader: options.evidenceReader,
        now,
      };
      const postingMatch = options.postingStore ? matchPostingRoute(url.pathname) : null;
      if (options.postingStore && postingMatch) {
        const response = await handlePostingRoute(
          request,
          { ...adminContext, postingStore: options.postingStore },
          postingMatch,
        );
        if (response) {
          return response;
        }
      }
      return handleAdminRoute(request, adminContext);
    }
    if (!url.pathname.startsWith("/api/v1/platform/auth/")) {
      return null;
    }

    if (request.method === "GET" && url.pathname === "/api/v1/platform/auth/config") {
      // FR-015 D-10: constant for old clients — platform sign-in always verifies TOTP.
      return json(200, { password_only_login: false });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/platform/auth/login") {
      return login(request);
    }
    if (request.method === "POST" && url.pathname === "/api/v1/platform/auth/logout") {
      return json(200, { ok: true }, clearCookieHeader(secure));
    }
    if (request.method === "GET" && url.pathname === "/api/v1/platform/auth/session") {
      const session = await readSession(request);
      if (!session) {
        return json(200, { authenticated: false });
      }
      const user = await options.store.getUserById(session.userId);
      if (!user || user.status !== "active") {
        return json(200, { authenticated: false }, clearCookieHeader(secure));
      }
      return json(200, {
        authenticated: true,
        user: { username: user.username, display_name: user.displayName, persona: user.persona },
      });
    }
    return json(404, { error: { code: "AUTH_ROUTE_NOT_FOUND" } });
  };

  const login = async (request: Request): Promise<Response> => {
    let body: { username?: unknown; password?: unknown; totp?: unknown };
    try {
      body = await request.json();
    } catch {
      return json(400, { error: { code: "LOGIN_BODY_INVALID" } });
    }
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const totp = typeof body.totp === "string" ? body.totp.trim() : "";
    // FR-015 D-10 / AC-015-2: username, password AND a TOTP code are always required (no password-only mode, no
    // shared demo code).
    if (!username || !password || !totp) {
      return json(400, { error: { code: "LOGIN_FIELDS_REQUIRED" } });
    }

    const nowMs = now().getTime();
    const failure = failures.get(username);
    if (failure && failure.lockedUntilMs > nowMs) {
      return json(429, { error: { code: "LOGIN_LOCKED", message: "too many failed attempts" } });
    }

    const user = await options.store.getUserByUsername(username);
    const passwordOk = user ? verifyPassword(password, user.passwordHash) : false;
    const step = user ? await matchTotpStep(user.totpSecret, totp, nowMs) : null;
    // Replay protection: a time-step is accepted once per user, and only after password and code both matched.
    const totpOk =
      user !== null && user.status === "active" && passwordOk && step !== null
        ? await options.store.consumeTotpStep(user.userId, step)
        : false;
    if (!user || user.status !== "active" || !passwordOk || !totpOk) {
      const next: FailureState = {
        count: (failure?.count ?? 0) + 1,
        lockedUntilMs: 0,
      };
      if (next.count >= LOGIN_MAX_FAILURES) {
        next.lockedUntilMs = nowMs + LOGIN_LOCKOUT_MS;
        next.count = 0;
      }
      failures.set(username, next);
      return json(401, { error: { code: "LOGIN_FAILED", message: "invalid credentials" } });
    }

    failures.delete(username);
    const token = await createSessionToken(user.userId, options.sessionSecret, nowMs, SESSION_TTL_SECONDS);
    return json(
      200,
      {
        ok: true,
        user: { username: user.username, display_name: user.displayName, persona: user.persona },
      },
      sessionCookieHeader(token, SESSION_TTL_SECONDS, secure),
    );
  };

  const handleLaunchRoute = async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (!isLaunchRoute(url.pathname)) {
      return null;
    }
    const found = await sessionUserFor(request).catch(() => null);
    const claims = found ? await mintFor(found).catch(() => null) : null;
    return launchRouter.handle(request, claims, found?.user.username);
  };

  const claimsHeadersFor = async (request: Request): Promise<Record<string, string> | null> => {
    try {
      const claims = await mintForSession(request);
      if (!claims) {
        return null;
      }
      return {
        "x-platform-claims": JSON.stringify(claims),
        "x-platform-claims-verified": "true",
      };
    } catch {
      return null;
    }
  };

  return { handleAuthRoute, handleLaunchRoute, claimsHeadersFor };
}

function parseCookie(header: string | null, name: string): string | null {
  if (!header) {
    return null;
  }
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) {
      continue;
    }
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

function sessionCookieHeader(token: string, ttlSeconds: number, secure: boolean): Record<string, string> {
  const attrs = [`${SESSION_COOKIE}=${token}`, "HttpOnly", "Path=/", "SameSite=Lax", `Max-Age=${ttlSeconds}`];
  if (secure) {
    attrs.push("Secure");
  }
  return { "set-cookie": attrs.join("; ") };
}

function clearCookieHeader(secure: boolean): Record<string, string> {
  const attrs = [`${SESSION_COOKIE}=`, "HttpOnly", "Path=/", "SameSite=Lax", "Max-Age=0"];
  if (secure) {
    attrs.push("Secure");
  }
  return { "set-cookie": attrs.join("; ") };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
