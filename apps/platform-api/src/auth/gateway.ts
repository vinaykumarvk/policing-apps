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
import { createSessionToken, matchTotpStep, reissueSessionToken, verifyPassword, verifySessionToken } from "./crypto";
import { mintPlatformClaims, type IdentityAdminStore } from "./identity";
import { createLaunchRouter, isLaunchRoute, isStepUpLaunch } from "./launch-routes";
import { handleHierarchyRoute, isHierarchyRoute } from "./hierarchy-routes";
import { handlePostingRoute, matchPostingRoute } from "./posting-routes";
import { todayIst, type PostingStore } from "./posting-store";
import { handleMyScope, MY_SCOPE_PATH } from "./scope-routes";
import { ROLE_TEMPLATES } from "./role-templates";
import type { AppRoleStore } from "./app-role-store";
import { createDelegationTokenRoute, delegationDecisionEvidence, type KavachServiceClient } from "./delegation-routes";
import { createInMemorySessionStore, isLiveSession, isSessionId, type SessionStore } from "./session-store";
import { createTokenRouter } from "./token-routes";
import type { JWK } from "jose";
import { postingClaim, type PlatformClaims, type PlatformSigningKey, type PostingClaim } from "../../../../packages/authz/src";

const SESSION_COOKIE = "platform_session";
const JWKS_PATH = "/api/v1/platform/.well-known/jwks.json";
const REVERIFY_PATH = "/api/v1/platform/auth/reverify";
const REVERIFY_AUDIT_ACTION = "platform.auth:reverify";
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
  /** TTL of the aud=kavach delegation token minted at a kavach launch (DELEGATION_LAUNCH_TTL_SECONDS; FR-008 §6.2). */
  delegationLaunchTtlSeconds?: number;
  /**
   * kavach-api service client for the delegation-token exchange (KAVACH_SERVICE_CLIENT_ID +
   * KAVACH_SERVICE_CLIENT_SECRET_HASH, API-PLAT-009). Absent → every exchange is refused (fail closed).
   */
  kavachServiceClient?: KavachServiceClient | null;
  /**
   * Platform-held domain roles (ADR-006 D-P1-4, platform.platform_app_role). When set, the aud=kavach delegation roles
   * are the user's platform_app_role rows for audience 'kavach', and the admin app-role routes are served.
   */
  appRoleStore?: AppRoleStore;
  /**
   * ADR-006 D-P1-3: the server-side platform session (platform.platform_session; Postgres store in server.ts). Login
   * creates a row; a cookie whose sid is unknown or revoked is no session. Default: a process-local store.
   */
  sessionStore?: SessionStore;
  /** D-P1-2 / P1-03: exact origins allowed to call the token and logout endpoints with credentials (PLATFORM_APP_ORIGINS). */
  appOrigins?: readonly string[];
  /** D-P1-2: Domain attribute of the pp_at_* cookies (PLATFORM_COOKIE_DOMAIN); unset -> host-only cookies. */
  cookieDomain?: string;
}

/**
 * Delegation roles (FR-008 §6.2): the user's role-template id plus each active posting's role_template. The template
 * id is resolved from the persona (platform_admin → platform_administrator; AP personas are their own template ids).
 */
export function delegationRolesFor(persona: string, postingRoles: readonly string[]): string[] {
  // an unmatched persona contributes no role (security review I-2): only known template ids are ever signed
  const template = ROLE_TEMPLATES.find((t) => t.persona === persona)?.id;
  return [...new Set([...(template ? [template] : []), ...postingRoles])];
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
    ...(options.delegationLaunchTtlSeconds !== undefined ? { delegationLaunchTtlSeconds: options.delegationLaunchTtlSeconds } : {}),
    now,
  });

  const sessionStore = options.sessionStore ?? createInMemorySessionStore();

  /** The signed platform cookie, signature and expiry checked; the session store is NOT consulted. */
  const readCookieSession = async (request: Request) => {
    const cookie = parseCookie(request.headers.get("cookie"), SESSION_COOKIE);
    if (!cookie) {
      return null;
    }
    return verifySessionToken(cookie, options.sessionSecret, now().getTime());
  };

  /** D-P1-3: a session exists only while its sid is a live platform_session row of the same user. */
  const readLiveSession = async (request: Request) => {
    const session = await readCookieSession(request);
    if (!session || !isSessionId(session.sessionId)) {
      return null;
    }
    const record = await sessionStore.get(session.sessionId);
    return isLiveSession(record, session.userId) ? { session, record } : null;
  };

  const readSession = async (request: Request) => (await readLiveSession(request))?.session ?? null;

  const sessionUserFor = async (request: Request) => {
    const live = await readLiveSession(request);
    if (!live) {
      return null;
    }
    const user = await options.store.getUserById(live.session.userId);
    if (!user || user.status !== "active") {
      return null;
    }
    return { session: live.session, record: live.record, user };
  };

  // P1-03: POST /auth/token (pp_at_<aud> cookies), POST /auth/logout (revoke + clear), GET /auth/login-redirect.
  const tokenRouter = createTokenRouter({
    sessionStore,
    liveSession: async (request) => {
      const found = await sessionUserFor(request);
      return found ? { user: found.user, record: found.record } : null;
    },
    cookieSessionId: async (request) => (await readCookieSession(request))?.sessionId ?? null,
    clearPlatformCookie: clearCookieHeader(secure)["set-cookie"],
    postingsFor: async (user) => {
      if (!options.postingStore) return [];
      const rows = await options.postingStore.activePostings(user.userId, todayIst(now()));
      return rows.map((row) =>
        postingClaim({
          path: row.nodePath,
          role_template: row.roleTemplate,
          is_additional_charge: row.isAdditionalCharge,
          level: row.nodeLevel,
          name_en: row.nodeNameEn,
        }),
      );
    },
    appRoleStore: options.appRoleStore,
    signingKey: options.signingKey,
    appOrigins: options.appOrigins ?? [],
    cookies: { secure, ...(options.cookieDomain ? { domain: options.cookieDomain } : {}) },
    now,
  });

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

  // aud=kavach delegation roles: platform_app_role(audience='kavach') when the store is configured (D-P1-4);
  // otherwise the role-template id plus active posting role templates (FR-008 §6.2).
  const kavachRolesFor = async (user: { userId: string; persona: string }): Promise<string[]> => {
    if (options.appRoleStore) {
      return options.appRoleStore.listRolesFor(user.userId, "kavach");
    }
    const postings = options.postingStore ? await options.postingStore.activePostings(user.userId, todayIst(now())) : [];
    return delegationRolesFor(user.persona, postings.map((p) => p.roleTemplate));
  };

  // API-PLAT-009: session mode (aud = kavach only) or the kavach-api token exchange (LLD FR-012 §5.1)
  const delegationRoute = createDelegationTokenRoute({
    signingKey: options.signingKey,
    jwks: options.jwks,
    serviceClient: options.kavachServiceClient ?? null,
    now,
    sessionSubject: async (request) => {
      const found = await sessionUserFor(request);
      if (!found) return null;
      const claims = (await mintFor(found)) as PlatformClaims & { postings?: PostingClaim[] };
      return {
        userId: found.user.userId,
        username: found.user.username,
        postings: claims.postings ?? [],
        roles: await kavachRolesFor(found.user),
      };
    },
    audit: async (e) => {
      await options.evidenceSink?.append(delegationDecisionEvidence({ ...e, now: now() }));
    },
  });

  const handleAuthRoute = async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const delegation = await delegationRoute.handle(request);
    if (delegation) {
      return delegation;
    }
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
        appRoleStore: options.appRoleStore,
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
    const tokenResponse = await tokenRouter.handle(request);
    if (tokenResponse) {
      return tokenResponse;
    }

    if (request.method === "GET" && url.pathname === "/api/v1/platform/auth/config") {
      // FR-015 D-10: constant for old clients — platform sign-in always verifies TOTP.
      return json(200, { password_only_login: false });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/platform/auth/login") {
      return login(request);
    }
    if (request.method === "POST" && url.pathname === REVERIFY_PATH) {
      return reverify(request);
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
      recordFailure(username, nowMs);
      return json(401, { error: { code: "LOGIN_FAILED", message: "invalid credentials" } });
    }

    failures.delete(username);
    // D-P1-3: every login is a platform_session row; the cookie carries its sid.
    const sid = await sessionStore.create(user.userId, new Date(nowMs));
    // FR-015 WP-5: the session records when TOTP was last verified (ma = now).
    const token = await createSessionToken(user.userId, options.sessionSecret, nowMs, SESSION_TTL_SECONDS, "totp", nowMs, sid);
    return json(
      200,
      {
        ok: true,
        user: { username: user.username, display_name: user.displayName, persona: user.persona },
      },
      sessionCookieHeader(token, SESSION_TTL_SECONDS, secure),
    );
  };

  /** Records one failed attempt for `username` in the shared login/reverify lockout map (5 → locked for 5 min). */
  const recordFailure = (username: string, nowMs: number): void => {
    const previous = failures.get(username);
    const next: FailureState = { count: (previous?.count ?? 0) + 1, lockedUntilMs: 0 };
    if (next.count >= LOGIN_MAX_FAILURES) {
      next.lockedUntilMs = nowMs + LOGIN_LOCKOUT_MS;
      next.count = 0;
    }
    failures.set(username, next);
  };

  /**
   * POST /api/v1/platform/auth/reverify (API-PLAT-017, LLD FR-015 WP-5): re-checks a TOTP code for the signed-in
   * subject and re-issues the same session (same s and e) with ma = now. Codes are single-use (AM-015-2:
   * consumeTotpStep), failures share the login lockout map, every decision is audited as platform.auth:reverify.
   */
  const reverify = async (request: Request): Promise<Response> => {
    const found = await sessionUserFor(request).catch(() => null);
    if (!found) {
      return json(401, { error: { code: "AUTH_REQUIRED" } });
    }
    // JSON only (P06 security review F-6): a cross-origin page cannot send application/json without a CORS
    // preflight, so a same-site sibling cannot burn the user's shared lockout counter with simple requests.
    const contentType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return json(400, { error: { code: "LOGIN_BODY_INVALID" } });
    }
    let body: { totp?: unknown; action?: unknown };
    try {
      body = await request.json();
    } catch {
      return json(400, { error: { code: "LOGIN_BODY_INVALID" } });
    }
    if (body === null || typeof body !== "object") {
      return json(400, { error: { code: "LOGIN_BODY_INVALID" } });
    }
    const totp = typeof body.totp === "string" ? body.totp : "";
    if (!/^\d{6}$/.test(totp) || (body.action !== undefined && body.action !== "report_publish")) {
      return json(400, { error: { code: "LOGIN_FIELDS_REQUIRED" } });
    }

    const nowMs = now().getTime();
    const username = found.user.username;
    const audit = async (outcome: "allow" | "deny", reason: string) => {
      const claims = await mintFor(found).catch(() => undefined);
      await options.evidenceSink?.append(
        adminDecisionEvidence({
          action: REVERIFY_AUDIT_ACTION,
          outcome,
          reason,
          path: REVERIFY_PATH,
          target: found.user.userId,
          claims,
          now: now(),
        }),
      );
    };

    const failure = failures.get(username);
    if (failure && failure.lockedUntilMs > nowMs) {
      await audit("deny", "LOGIN_LOCKED");
      return json(429, { error: { code: "LOGIN_LOCKED", message: "too many failed attempts" } });
    }
    const step = await matchTotpStep(found.user.totpSecret, totp, nowMs);
    const totpOk = step !== null ? await options.store.consumeTotpStep(found.user.userId, step) : false;
    if (!totpOk) {
      recordFailure(username, nowMs);
      await audit("deny", "LOGIN_FAILED");
      return json(401, { error: { code: "LOGIN_FAILED", message: "invalid code" } });
    }

    failures.delete(username);
    // D-P1-5: reverified_at on the server-side session drives the stepup_at claim of access tokens.
    await sessionStore.markReverified(found.record.sid, new Date(nowMs));
    const token = await reissueSessionToken(found.session, options.sessionSecret, nowMs);
    await audit("allow", "REVERIFIED");
    const remainingSeconds = Math.max(1, Math.ceil((found.session.expiresAtMs - nowMs) / 1000));
    return json(
      200,
      { ok: true, mfa_at: new Date(nowMs).toISOString() },
      sessionCookieHeader(token, remainingSeconds, secure),
    );
  };

  const handleLaunchRoute = async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (!isLaunchRoute(url.pathname)) {
      return null;
    }
    const found = await sessionUserFor(request).catch(() => null);
    const claims = found ? await mintFor(found).catch(() => null) : null;
    const response = await launchRouter.handle(request, claims, found?.user.username, found?.session.mfaAtMs, {
      delegationRoles: async () => (found ? kavachRolesFor(found.user) : []),
    });
    // FR-015 WP-5 (P06 security review F-2): a fresh TOTP buys ONE step-up launch. When a step-up token was minted, the
    // same session (same s/e) is re-issued without `ma`, so the next step-up launch goes through reverify again.
    const location = response?.headers.get("location") ?? "";
    if (found && response && response.status === 302 && isStepUpLaunch(url) && location.includes("#sso=")) {
      const token = await reissueSessionToken(found.session, options.sessionSecret, undefined);
      const remainingSeconds = Math.max(1, Math.ceil((found.session.expiresAtMs - now().getTime()) / 1000));
      const headers = new Headers(response.headers);
      headers.append("set-cookie", sessionCookieHeader(token, remainingSeconds, secure)["set-cookie"]);
      return new Response(null, { status: 302, headers });
    }
    return response;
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
