// ADR-006 Phase 1, P1-03: platform-api as the only session holder and the only issuer of domain access
// (D-P1-2 transport, D-P1-3 session/logout, D-P1-5 step-up). Covers POST /api/v1/platform/auth/token (every response
// code, the exact pp_at_<aud> cookie attributes, no token in the body, the minted token verified with authz
// verifyAccessToken), the revoking logout, CORS from PLATFORM_APP_ORIGINS, the login-redirect helper, the 15-minute
// stepup_at window on a fake clock, and the Postgres session store / migration 008 on the throwaway test database.
// Signing keys are generated per run; the TOTP secret is the public RFC 6238 test vector (fr015-helpers).
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ACCESS_TOKEN_AUDIENCES,
  ConfigError,
  createJwksResolver,
  verifyAccessToken,
  type AccessTokenClaims,
  type JwksResolver,
} from "../../../../packages/authz/src";
import { generateTestKeyPair, publicKeysJson, type TestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import type { AppRoleStore } from "../auth/app-role-store";
import { createPgAppRoleStore } from "../auth/app-role-store";
import { createSessionToken } from "../auth/crypto";
import { createAuthGateway, type AuthGateway } from "../auth/gateway";
import { gatewayOptionsFromEnv, type GatewayEnvDeps } from "../auth/gateway-env";
import { createInMemorySessionStore, createPgSessionStore, type SessionStore } from "../auth/session-store";
import {
  LOGIN_REDIRECT_PATH,
  LOGOUT_PATH,
  STEPUP_WINDOW_SECONDS,
  TOKEN_PATH,
  COOKIE_DOMAIN_IGNORED_WARNING,
  parseAppOrigins,
  resolveReturnTo,
  sameOriginReturnPath,
  validateReturnTo,
} from "../auth/token-routes";
import { cloneDb, createUser, fakeClock, harness, insertPosting, NODES, requireDbReady, type Harness } from "./fr008-helpers";
import { NOW, PASSWORD, SESSION_SECRET, cookieOf, currentCode, loginRequest, personaStore } from "./fr015-helpers";

const PLATFORM = "http://platform";
const DOPAMS_UI = "https://police-dopams.example.org";
const FORENSIC_UI = "https://police-forensic.example.org";
const ORIGINS = `${DOPAMS_UI}, ${FORENSIC_UI}`;
const ANALYST = "user-forensic_analyst";
const OFFICER = "user-investigating_officer";

let pair: TestKeyPair;
let jwks: JwksResolver;
let clock: Date;
let sessions: SessionStore;
let gateway: AuthGateway;

const at = (offsetSeconds: number) => new Date(NOW.getTime() + offsetSeconds * 1000);

/** Platform-held roles (D-P1-4): the analyst holds forensic and social-media roles, the officer none at all. */
function memoryRoles(grants: Record<string, Record<string, string[]>>): AppRoleStore {
  const unused = async (): Promise<never> => {
    throw new Error("not used by the token endpoint");
  };
  return {
    listRolesFor: async (userId, audience) => [...(grants[userId]?.[audience] ?? [])].sort(),
    listGrants: unused,
    grant: unused,
    revoke: unused,
  };
}
const ROLES = memoryRoles({ [ANALYST]: { forensic: ["FORENSIC_ANALYST", "REPORT_PUBLISHER"], "social-media": ["VIEWER"] } });

async function build(env: Record<string, string> = {}, deps: Partial<GatewayEnvDeps> = {}): Promise<AuthGateway> {
  return createAuthGateway(
    await gatewayOptionsFromEnv(
      {
        PLATFORM_SESSION_SECRET: SESSION_SECRET,
        PLATFORM_TOKEN_SIGNING_KEY: await pair.privateJwkJson(),
        PLATFORM_APP_ORIGINS: ORIGINS,
        ...env,
      },
      { store: personaStore(), now: () => clock, secureCookies: false, appRoleStore: ROLES, sessionStore: sessions, ...deps },
    ),
  );
}

beforeAll(async () => {
  pair = await generateTestKeyPair();
  jwks = createJwksResolver({ publicKeysJson: publicKeysJson(pair) })!;
});

beforeEach(async () => {
  clock = NOW;
  sessions = createInMemorySessionStore();
  gateway = await build();
});

async function signIn(username = "forensic_analyst", g: AuthGateway = gateway): Promise<string> {
  const response = await g.handleAuthRoute(loginRequest({ username, password: PASSWORD, totp: await currentCode(clock) }));
  expect(response?.status).toBe(200);
  return cookieOf(response);
}

function tokenRequest(cookie: string | null, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${PLATFORM}${TOKEN_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const requestToken = (cookie: string | null, audience: unknown, headers: Record<string, string> = {}, g = gateway) =>
  g.handleAuthRoute(tokenRequest(cookie, { audience }, headers));

const logout = (cookie: string | null, headers: Record<string, string> = {}, g = gateway) =>
  g.handleAuthRoute(
    new Request(`${PLATFORM}${LOGOUT_PATH}`, { method: "POST", headers: { ...(cookie ? { cookie } : {}), ...headers } }),
  );

const errorCode = async (response: Response | null) =>
  ((await response!.clone().json()) as { error?: { code?: string } }).error?.code;

const setCookies = (response: Response | null) => response?.headers.getSetCookie() ?? [];

/** The pp_at_<aud> token value from a token response. */
function tokenOf(response: Response | null, audience: string): string {
  const line = setCookies(response).find((c) => c.startsWith(`pp_at_${audience}=`));
  expect(line, `pp_at_${audience} cookie`).toBeDefined();
  return line!.split(";")[0].slice(`pp_at_${audience}=`.length);
}

async function claimsOf(response: Response | null, audience: string, now = clock): Promise<AccessTokenClaims> {
  const verified = await verifyAccessToken(tokenOf(response, audience), { audience, jwks, now });
  expect(verified.ok).toBe(true);
  return (verified as { ok: true; claims: AccessTokenClaims }).claims;
}

async function sidOf(cookie: string): Promise<string> {
  const payload = cookie.split("=").slice(1).join("=").split(".")[0];
  return (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { s: string }).s;
}

describe("platform session (D-P1-3): login inserts a platform_session row", () => {
  it("the platform cookie carries a uuid sid that is a live row of the signed-in user", async () => {
    const cookie = await signIn();
    const sid = await sidOf(cookie);
    expect(sid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const row = await sessions.get(sid);
    expect(row).toMatchObject({ sid, userId: ANALYST, revokedAt: null, reverifiedAt: null });
    expect(row?.createdAt.toISOString()).toBe(NOW.toISOString());
  });

  it("a correctly signed cookie whose sid is unknown is no session (token 401, /auth/session unauthenticated)", async () => {
    const forged = `platform_session=${await createSessionToken(ANALYST, SESSION_SECRET, NOW.getTime(), 3600, "totp", NOW.getTime(), randomUUID())}`;
    const response = await requestToken(forged, "forensic");
    expect(response?.status).toBe(401);
    expect(await errorCode(response)).toBe("AUTH_REQUIRED");
    const session = await gateway.handleAuthRoute(new Request(`${PLATFORM}/api/v1/platform/auth/session`, { headers: { cookie: forged } }));
    expect(await session!.json()).toEqual({ authenticated: false });
    expect(await gateway.claimsHeadersFor(new Request(`${PLATFORM}/`, { headers: { cookie: forged } }))).toBeNull();
  });

  it("a stateless cookie from before P1-03 (non-uuid sid) is no session", async () => {
    const legacy = `platform_session=${await createSessionToken(ANALYST, SESSION_SECRET, NOW.getTime(), 3600)}`;
    expect((await requestToken(legacy, "forensic"))?.status).toBe(401);
  });

  it("another user's live sid in a cookie signed for a different user is refused", async () => {
    const sid = await sidOf(await signIn());
    const crossed = `platform_session=${await createSessionToken(OFFICER, SESSION_SECRET, NOW.getTime(), 3600, "totp", NOW.getTime(), sid)}`;
    expect((await requestToken(crossed, "forensic"))?.status).toBe(401);
  });
});

describe("POST /api/v1/platform/auth/token — response codes", () => {
  it("401 AUTH_REQUIRED without a platform session, and no cookie is set", async () => {
    const response = await requestToken(null, "forensic");
    expect(response?.status).toBe(401);
    expect(await errorCode(response)).toBe("AUTH_REQUIRED");
    expect(setCookies(response)).toEqual([]);
  });

  it("401 AUTH_REQUIRED for a revoked session (logout, then token)", async () => {
    const cookie = await signIn();
    expect((await logout(cookie))?.status).toBe(200);
    const response = await requestToken(cookie, "forensic");
    expect(response?.status).toBe(401);
    expect(await errorCode(response)).toBe("AUTH_REQUIRED");
    expect(setCookies(response)).toEqual([]);
  });

  it("400 AUDIENCE_UNKNOWN for anything but the six service ids", async () => {
    const cookie = await signIn();
    for (const audience of ["platform", "social_media", "FORENSIC", "", null, 7, ["forensic"], undefined]) {
      const response = await requestToken(cookie, audience);
      expect(response?.status, JSON.stringify(audience)).toBe(400);
      expect(await errorCode(response)).toBe("AUDIENCE_UNKNOWN");
      expect(setCookies(response)).toEqual([]);
    }
    const garbage = await gateway.handleAuthRoute(tokenRequest(cookie, "{not json"));
    expect(garbage?.status).toBe(400);
    expect(await errorCode(garbage)).toBe("AUDIENCE_UNKNOWN");
    const textPlain = await gateway.handleAuthRoute(
      new Request(`${PLATFORM}${TOKEN_PATH}`, {
        method: "POST",
        headers: { cookie, "content-type": "text/plain" },
        body: JSON.stringify({ audience: "forensic" }),
      }),
    );
    expect(textPlain?.status).toBe(400);
  });

  it("403 AUDIENCE_NOT_ENTITLED when the user holds no platform_app_role for the audience", async () => {
    const analyst = await signIn();
    for (const audience of ["dopams", "kavach", "iqw", "knowledge"]) {
      const response = await requestToken(analyst, audience);
      expect(response?.status).toBe(403);
      expect(await errorCode(response)).toBe("AUDIENCE_NOT_ENTITLED");
      expect(setCookies(response)).toEqual([]);
    }
    const officer = await signIn("investigating_officer");
    expect(await errorCode(await requestToken(officer, "forensic"))).toBe("AUDIENCE_NOT_ENTITLED");
  });

  it("200 {audience, expires_at} with the token only in the pp_at_<aud> cookie, never in the body", async () => {
    const cookie = await signIn();
    const response = await requestToken(cookie, "forensic");
    expect(response?.status).toBe(200);
    const text = await response!.clone().text();
    expect(JSON.parse(text)).toEqual({ audience: "forensic", expires_at: at(300).toISOString() });
    const token = tokenOf(response, "forensic");
    expect(token.split(".")).toHaveLength(3);
    expect(text).not.toContain(token);
    expect(text).not.toContain(token.split(".")[1]);
    expect(response?.headers.get("cache-control")).toBe("no-store");
  });
});

describe("ADR-006 D-P5-1: token exchange for the entity-registry and read-models audiences", () => {
  const entityRoles = memoryRoles({
    [ANALYST]: { forensic: ["FORENSIC_ANALYST"], "entity-registry": ["viewer", "reviewer"], "read-models": ["viewer"] },
  });

  it("200 for entity-registry and read-models: at+jwt with the platform_app_role keys, cookie Path=/api/<aud>/", async () => {
    const g = await build({}, { appRoleStore: entityRoles });
    const cookie = await signIn("forensic_analyst", g);
    for (const [audience, roles] of [["entity-registry", ["reviewer", "viewer"]], ["read-models", ["viewer"]]] as const) {
      const response = await requestToken(cookie, audience, {}, g);
      expect(response?.status).toBe(200);
      expect(await response!.clone().json()).toEqual({ audience, expires_at: at(300).toISOString() });
      const claims = await claimsOf(response, audience);
      expect(claims).toMatchObject({ aud: audience, roles: [...roles], sub: ANALYST });
      const [line] = setCookies(response);
      expect(line).toMatch(new RegExp(`^pp_at_${audience}=[^;]+; HttpOnly; SameSite=Strict; Path=/api/${audience}/; Max-Age=300$`));
      // A token for one platform audience is refused by every other audience.
      expect(await verifyAccessToken(tokenOf(response, audience), { audience: "dopams", jwks, now: clock })).toEqual({
        ok: false,
        code: "TOKEN_AUDIENCE",
      });
    }
  });

  it("403 AUDIENCE_NOT_ENTITLED without a role on the audience (same entitlement rule as the domain audiences)", async () => {
    const officer = await signIn("investigating_officer");
    const analyst = await signIn();
    for (const cookie of [officer, analyst]) {
      for (const audience of ["entity-registry", "read-models"]) {
        const response = await requestToken(cookie, audience);
        expect(response?.status).toBe(403);
        expect(await errorCode(response)).toBe("AUDIENCE_NOT_ENTITLED");
        expect(setCookies(response)).toEqual([]);
      }
    }
  });

  it("400 AUDIENCE_UNKNOWN for read-side (audiences are services.json ids)", async () => {
    const response = await requestToken(await signIn(), "read-side");
    expect(response?.status).toBe(400);
    expect(await errorCode(response)).toBe("AUDIENCE_UNKNOWN");
  });
});

describe("D-P2-3 cookie attributes (host-only, Path=/api/<aud>/)", () => {
  it("development: pp_at_<aud>=<token>; HttpOnly; SameSite=Strict; Path=/api/forensic/; Max-Age=300 — no Secure, no Domain", async () => {
    const response = await requestToken(await signIn(), "forensic");
    const [line] = setCookies(response);
    expect(setCookies(response)).toHaveLength(1);
    expect(line).toMatch(
      /^pp_at_forensic=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+; HttpOnly; SameSite=Strict; Path=\/api\/forensic\/; Max-Age=300$/,
    );
    expect(line).not.toMatch(/Secure|Domain=/);
  });

  it("production: Secure, never a Domain attribute", async () => {
    const prod = await build({}, { secureCookies: true });
    const hostOnly = setCookies(await requestToken(await signIn("forensic_analyst", prod), "forensic", {}, prod))[0];
    expect(hostOnly).toMatch(/^pp_at_forensic=[^;]+; HttpOnly; SameSite=Strict; Path=\/api\/forensic\/; Max-Age=300; Secure$/);
  });

  it("each audience's cookie is scoped to its own API prefix: Path=/api/dopams/, Path=/api/social-media/, …", async () => {
    const allRoles = memoryRoles({ [ANALYST]: Object.fromEntries(ACCESS_TOKEN_AUDIENCES.map((aud) => [aud, ["VIEWER"]])) });
    const g = await build({}, { appRoleStore: allRoles });
    const cookie = await signIn("forensic_analyst", g);
    const expected: Record<string, string> = {
      dopams: "Path=/api/dopams/",
      forensic: "Path=/api/forensic/",
      "social-media": "Path=/api/social-media/",
      kavach: "Path=/api/kavach/",
    };
    for (const [audience, path] of Object.entries(expected)) {
      const lines = setCookies(await requestToken(cookie, audience, {}, g));
      expect(lines, audience).toHaveLength(1);
      expect(lines[0].split("; ").filter((a) => a.startsWith("Path=")), audience).toEqual([path]);
      expect(lines[0], audience).not.toMatch(/Domain=/i);
    }
    // literal spot checks of the edge mapping /api/<aud>/ <-> pp_at_<aud> (D-P2-1)
    const dopams = setCookies(await requestToken(cookie, "dopams", {}, g))[0];
    expect(dopams).toMatch(/^pp_at_dopams=[^;]+; HttpOnly; SameSite=Strict; Path=\/api\/dopams\/; Max-Age=300$/);
    expect(dopams).toContain("; Path=/api/dopams/;");
    const social = setCookies(await requestToken(cookie, "social-media", {}, g))[0];
    expect(social).toContain("; Path=/api/social-media/;");
  });

  it("raise112 is for Telangana only: a role granted to another tenant's user gives no token", async () => {
    const g = await build({}, { appRoleStore: memoryRoles({ [ANALYST]: { raise112: ["administrator"] } }) });
    const response = await requestToken(await signIn("forensic_analyst", g), "raise112", {}, g);
    expect(response?.status).toBe(403);
    expect(setCookies(response)).toEqual([]);
    const user = (await personaStore().getUserById(ANALYST))!;
    const store = { ...personaStore(), getUserById: async () => ({ ...user, tenantId: "telangana-police" }), getUserByUsername: async () => ({ ...user, tenantId: "telangana-police" }) };
    const ts = await build({}, { store: store as never, appRoleStore: memoryRoles({ [ANALYST]: { raise112: ["administrator"] } }) });
    expect((await requestToken(await signIn("forensic_analyst", ts), "raise112", {}, ts))?.status).toBe(200);
  });

  it("the cookie name keeps the hyphen: pp_at_social-media", async () => {
    const response = await requestToken(await signIn(), "social-media");
    expect(response?.status).toBe(200);
    expect(setCookies(response)[0]).toMatch(/^pp_at_social-media=/);
    expect(await response!.json()).toEqual({ audience: "social-media", expires_at: at(300).toISOString() });
  });

  it("PLATFORM_COOKIE_DOMAIN is ignored: one startup warning, cookies stay host-only", async () => {
    const warnings: string[] = [];
    const legacy = await build({ PLATFORM_COOKIE_DOMAIN: "adssoftek.example" }, { secureCookies: true, warn: (m) => void warnings.push(m) });
    expect(warnings).toEqual([COOKIE_DOMAIN_IGNORED_WARNING]);
    expect(warnings[0]).toMatch(/PLATFORM_COOKIE_DOMAIN.*ignored/);
    const line = setCookies(await requestToken(await signIn("forensic_analyst", legacy), "forensic", {}, legacy))[0];
    expect(line).toMatch(/^pp_at_forensic=[^;]+; HttpOnly; SameSite=Strict; Path=\/api\/forensic\/; Max-Age=300; Secure$/);
    const cleared = setCookies(await logout(null, {}, legacy));
    expect(cleared.some((l) => /Domain=/i.test(l))).toBe(false);
    // a value that used to be refused at startup is no longer even parsed
    const quiet: string[] = [];
    await expect(build({ PLATFORM_COOKIE_DOMAIN: "https://not a domain" }, { warn: (m) => void quiet.push(m) })).resolves.toBeDefined();
    expect(quiet).toEqual([COOKIE_DOMAIN_IGNORED_WARNING]);
    // unset or empty: no warning
    const none: string[] = [];
    await build({ PLATFORM_COOKIE_DOMAIN: "" }, { warn: (m) => void none.push(m) });
    await build({}, { warn: (m) => void none.push(m) });
    expect(none).toEqual([]);
  });
});

describe("minted token (D-P1-1)", () => {
  it("verifies with authz verifyAccessToken for its audience and carries roles, sid, scope, auth_time", async () => {
    const cookie = await signIn();
    clock = at(45);
    const response = await requestToken(cookie, "forensic");
    const claims = await claimsOf(response, "forensic");
    expect(claims).toMatchObject({
      iss: "platform-api",
      aud: "forensic",
      sub: ANALYST,
      preferred_username: "forensic_analyst",
      roles: ["FORENSIC_ANALYST", "REPORT_PUBLISHER"],
      sid: await sidOf(cookie),
      auth_time: Math.floor(NOW.getTime() / 1000),
      iat: Math.floor(at(45).getTime() / 1000),
      exp: Math.floor(at(345).getTime() / 1000),
      postings: [],
    });
    expect(claims.scope).toEqual({ tenant: expect.any(String), nodes: [] });
    expect(claims.stepup_at).toBeUndefined();
    // audience-bound: the forensic token is not a social-media or dopams token
    for (const other of ["social-media", "dopams"]) {
      expect(await verifyAccessToken(tokenOf(response, "forensic"), { audience: other, jwks, now: clock })).toEqual({
        ok: false,
        code: "TOKEN_AUDIENCE",
      });
    }
  });

  it("roles are the audience's platform_app_role rows only", async () => {
    const claims = await claimsOf(await requestToken(await signIn(), "social-media"), "social-media");
    expect(claims.roles).toEqual(["VIEWER"]);
  });

  it("the token endpoint moves last_seen_at forward", async () => {
    const cookie = await signIn();
    clock = at(120);
    await requestToken(cookie, "forensic");
    expect((await sessions.get(await sidOf(cookie)))?.lastSeenAt.toISOString()).toBe(at(120).toISOString());
  });
});

describe("POST /api/v1/platform/auth/logout (D-P1-3)", () => {
  it("revokes the sid: the row gets revoked_at, token requests are 401, /auth/session is unauthenticated", async () => {
    const cookie = await signIn();
    expect((await requestToken(cookie, "forensic"))?.status).toBe(200);
    clock = at(30);
    const response = await logout(cookie);
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({ ok: true });
    const row = await sessions.get(await sidOf(cookie));
    expect(row?.revokedAt?.toISOString()).toBe(at(30).toISOString());
    expect((await requestToken(cookie, "forensic"))?.status).toBe(401);
    const session = await gateway.handleAuthRoute(new Request(`${PLATFORM}/api/v1/platform/auth/session`, { headers: { cookie } }));
    expect(await session!.json()).toEqual({ authenticated: false });
    expect(await gateway.claimsHeadersFor(new Request(`${PLATFORM}/`, { headers: { cookie } }))).toBeNull();
  });

  it("clears the platform cookie and every pp_at_* cookie with its own Path=/api/<aud>/ (Max-Age=0, no Domain)", async () => {
    const cookie = await signIn();
    const response = await logout(`${cookie}; pp_at_forensic=abc; pp_at_legacy-app=x; other=1`);
    const lines = setCookies(response);
    expect(lines).toContain("platform_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0");
    for (const audience of [...ACCESS_TOKEN_AUDIENCES, "legacy-app"]) {
      expect(lines).toContain(`pp_at_${audience}=; HttpOnly; SameSite=Strict; Path=/api/${audience}/; Max-Age=0`);
    }
    expect(lines).toContain("pp_at_dopams=; HttpOnly; SameSite=Strict; Path=/api/dopams/; Max-Age=0");
    expect(lines).toContain("pp_at_social-media=; HttpOnly; SameSite=Strict; Path=/api/social-media/; Max-Age=0");
    expect(lines.some((l) => l.startsWith("other="))).toBe(false);
    expect(lines.some((l) => /Domain=/i.test(l))).toBe(false);
    expect(lines).toHaveLength(1 + ACCESS_TOKEN_AUDIENCES.length + 1);
  });

  it("clears each pp_at_* with the same Path it was set with, and Secure in production", async () => {
    const prod = await build({}, { secureCookies: true });
    const cookie = await signIn("forensic_analyst", prod);
    const set = setCookies(await requestToken(cookie, "forensic", {}, prod))[0];
    const lines = setCookies(await logout(cookie, {}, prod));
    const cleared = lines.find((l) => l.startsWith("pp_at_forensic="))!;
    expect(cleared).toBe("pp_at_forensic=; HttpOnly; SameSite=Strict; Path=/api/forensic/; Max-Age=0; Secure");
    // same attributes as the Set-Cookie that created it, apart from value and Max-Age
    expect(cleared.split("; ").slice(1).filter((a) => !a.startsWith("Max-Age"))).toEqual(
      set.split("; ").slice(1).filter((a) => !a.startsWith("Max-Age")),
    );
    for (const audience of ACCESS_TOKEN_AUDIENCES) {
      expect(lines).toContain(`pp_at_${audience}=; HttpOnly; SameSite=Strict; Path=/api/${audience}/; Max-Age=0; Secure`);
    }
  });

  it("without a session it still clears every cookie; a second logout is harmless", async () => {
    const lines = setCookies(await logout(null));
    expect(lines).toHaveLength(1 + ACCESS_TOKEN_AUDIENCES.length);
    const cookie = await signIn();
    expect((await logout(cookie))?.status).toBe(200);
    expect((await logout(cookie))?.status).toBe(200);
  });

  it("a new login after logout is a new, live session", async () => {
    const first = await signIn();
    await logout(first);
    clock = at(60);
    const second = await signIn();
    expect(await sidOf(second)).not.toBe(await sidOf(first));
    expect((await requestToken(second, "forensic"))?.status).toBe(200);
    expect((await requestToken(first, "forensic"))?.status).toBe(401);
  });
});

describe("CORS from PLATFORM_APP_ORIGINS (exact match, no wildcard)", () => {
  const preflight = (path: string, origin: string) =>
    gateway.handleAuthRoute(
      new Request(`${PLATFORM}${path}`, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
      }),
    );

  it("an allowed origin gets Access-Control-Allow-Origin = that origin and Access-Control-Allow-Credentials: true", async () => {
    const cookie = await signIn();
    const ok = await requestToken(cookie, "forensic", { origin: FORENSIC_UI });
    expect(ok?.status).toBe(200);
    expect(ok?.headers.get("Access-Control-Allow-Origin")).toBe(FORENSIC_UI);
    expect(ok?.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(ok?.headers.get("vary")).toContain("Origin");
    // error responses are readable by the allowed UI too (it must see 401 / 403)
    const denied = await requestToken(null, "forensic", { origin: DOPAMS_UI });
    expect(denied?.status).toBe(401);
    expect(denied?.headers.get("Access-Control-Allow-Origin")).toBe(DOPAMS_UI);
    expect(denied?.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    const out = await logout(cookie, { origin: DOPAMS_UI });
    expect(out?.headers.get("Access-Control-Allow-Origin")).toBe(DOPAMS_UI);
    expect(out?.headers.get("Access-Control-Allow-Credentials")).toBe("true");
  });

  it("any other origin gets no CORS headers at all", async () => {
    const cookie = await signIn();
    for (const origin of [
      "https://evil.example.org",
      `${FORENSIC_UI}.evil.example`,
      `${FORENSIC_UI}/`,
      "http://police-forensic.example.org",
      "https://police-forensic.example.org:8443",
      "null",
      "*",
    ]) {
      const response = await requestToken(cookie, "forensic", { origin });
      expect(response?.headers.get("Access-Control-Allow-Origin"), origin).toBeNull();
      expect(response?.headers.get("Access-Control-Allow-Credentials"), origin).toBeNull();
      const pre = await preflight(TOKEN_PATH, origin);
      expect(pre?.headers.get("Access-Control-Allow-Origin"), origin).toBeNull();
      expect(pre?.headers.get("Access-Control-Allow-Credentials"), origin).toBeNull();
      expect(pre?.headers.get("Access-Control-Allow-Methods"), origin).toBeNull();
    }
  });

  it("preflight for an allowed origin on /token and /logout: 204 with methods, headers and credentials", async () => {
    for (const path of [TOKEN_PATH, LOGOUT_PATH]) {
      const response = await preflight(path, DOPAMS_UI);
      expect(response?.status).toBe(204);
      expect(response?.headers.get("Access-Control-Allow-Origin")).toBe(DOPAMS_UI);
      expect(response?.headers.get("Access-Control-Allow-Credentials")).toBe("true");
      expect(response?.headers.get("Access-Control-Allow-Methods")).toContain("POST");
      expect(response?.headers.get("Access-Control-Allow-Headers")).toContain("content-type");
    }
  });

  it("no PLATFORM_APP_ORIGINS configured → no origin is ever allowed", async () => {
    const closed = await build({ PLATFORM_APP_ORIGINS: "" });
    const response = await requestToken(await signIn("forensic_analyst", closed), "forensic", { origin: DOPAMS_UI }, closed);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(response?.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  });

  it("PLATFORM_APP_ORIGINS refuses wildcards, paths and other schemes (process does not start)", async () => {
    expect(parseAppOrigins(`${DOPAMS_UI},${FORENSIC_UI}`)).toEqual([DOPAMS_UI, FORENSIC_UI]);
    expect(parseAppOrigins(undefined)).toEqual([]);
    for (const bad of ["*", "https://*.example.org", `${DOPAMS_UI}/`, `${DOPAMS_UI}/app`, "ftp://x.example.org", "police-dopams.example.org"]) {
      expect(() => parseAppOrigins(bad), bad).toThrow(ConfigError);
      await expect(build({ PLATFORM_APP_ORIGINS: bad })).rejects.toThrow(ConfigError);
    }
  });
});

describe("GET /api/v1/platform/auth/login-redirect?return_to=", () => {
  const check = (returnTo: string | null) =>
    gateway.handleAuthRoute(
      new Request(`${PLATFORM}${LOGIN_REDIRECT_PATH}${returnTo === null ? "" : `?return_to=${encodeURIComponent(returnTo)}`}`),
    );

  it("accepts a return_to whose origin is allowlisted", async () => {
    const response = await check(`${DOPAMS_UI}/cases/42?tab=evidence`);
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({ return_to: `${DOPAMS_UI}/cases/42?tab=evidence` });
  });

  it("D-P2-4: accepts same-origin paths (\"/\" alone or \"/\" + a non-\"/\" character) as they are", async () => {
    for (const ok of ["/", "/dopams/", "/dopams/#/cases/42", "/social/?tab=x", "/kavach/", "/forensic/reports/7"]) {
      const response = await check(ok);
      expect(response?.status, ok).toBe(200);
      expect(await response!.json(), ok).toEqual({ return_to: ok });
    }
  });

  const HOSTILE = [
    "//evil",
    "//evil.example.org/x",
    "https://evil",
    "https://evil.example.org/",
    "/\\evil",
    "/\\/evil",
    "\\\\evil",
    "/\t/evil",
    "/\n/evil",
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,x",
    "evil.example.org",
    `${DOPAMS_UI}.evil.example/`,
    `https://u:p@police-dopams.example.org/`,
  ];

  it("D-P2-4: anything else (//evil, https://evil, /\\evil, javascript:, …) falls back to \"/\"", async () => {
    for (const bad of [null, "", ...HOSTILE]) {
      const response = await check(bad);
      expect(response?.status, String(bad)).toBe(200);
      expect(await response!.json(), String(bad)).toEqual({ return_to: "/" });
    }
    expect(validateReturnTo(`${FORENSIC_UI}/x`, [DOPAMS_UI])).toBeNull();
  });

  it("the rule as functions: sameOriginReturnPath, validateReturnTo, resolveReturnTo", () => {
    for (const bad of HOSTILE) {
      expect(sameOriginReturnPath(bad), bad).toBeNull();
      expect(validateReturnTo(bad, [DOPAMS_UI]), bad).toBeNull();
      expect(resolveReturnTo(bad, [DOPAMS_UI]), bad).toBe("/");
    }
    expect(sameOriginReturnPath("/")).toBe("/");
    expect(sameOriginReturnPath("/dopams/")).toBe("/dopams/");
    expect(sameOriginReturnPath("dopams/")).toBeNull();
    expect(sameOriginReturnPath(`/${"a".repeat(2048)}`)).toBeNull();
    expect(resolveReturnTo("/social/", [])).toBe("/social/");
    expect(resolveReturnTo(`${DOPAMS_UI}/x`, [DOPAMS_UI])).toBe(`${DOPAMS_UI}/x`);
    expect(resolveReturnTo(`${DOPAMS_UI}/x`, [])).toBe("/");
  });
});

describe("step-up claim (D-P1-5): stepup_at only within 15 minutes of reverify", () => {
  const reverify = async (cookie: string) => {
    const response = await gateway.handleAuthRoute(
      new Request(`${PLATFORM}/api/v1/platform/auth/reverify`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ totp: await currentCode(clock) }),
      }),
    );
    expect(response?.status).toBe(200);
    return cookieOf(response);
  };

  it("no reverify → no stepup_at; reverify → stepup_at = reverified_at; still at 15 min; gone at 16 min (fake clock)", async () => {
    const cookie = await signIn();
    clock = at(60);
    expect((await claimsOf(await requestToken(cookie, "forensic"), "forensic")).stepup_at).toBeUndefined();

    const reverified = await reverify(cookie);
    const reverifiedAt = Math.floor(at(60).getTime() / 1000);
    expect((await sessions.get(await sidOf(cookie)))?.reverifiedAt?.toISOString()).toBe(at(60).toISOString());

    expect((await claimsOf(await requestToken(reverified, "forensic"), "forensic")).stepup_at).toBe(reverifiedAt);

    clock = at(60 + 10 * 60);
    expect((await claimsOf(await requestToken(reverified, "forensic"), "forensic")).stepup_at).toBe(reverifiedAt);

    clock = at(60 + STEPUP_WINDOW_SECONDS);
    expect((await claimsOf(await requestToken(reverified, "forensic"), "forensic")).stepup_at).toBe(reverifiedAt);

    clock = at(60 + 16 * 60);
    const late = await claimsOf(await requestToken(reverified, "forensic"), "forensic");
    expect(late.stepup_at).toBeUndefined();
    expect("stepup_at" in late).toBe(false);
  });

  it("the original cookie of the same session also gets stepup_at (the claim lives on the server-side session)", async () => {
    const cookie = await signIn();
    clock = at(60);
    await reverify(cookie);
    clock = at(120);
    expect((await claimsOf(await requestToken(cookie, "forensic"), "forensic")).stepup_at).toBe(Math.floor(at(60).getTime() / 1000));
  });

  it("a revoked session cannot be re-verified", async () => {
    const cookie = await signIn();
    await logout(cookie);
    clock = at(60);
    const response = await gateway.handleAuthRoute(
      new Request(`${PLATFORM}/api/v1/platform/auth/reverify`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ totp: await currentCode(clock) }),
      }),
    );
    expect(response?.status).toBe(401);
  });
});

describe("Postgres: migration 008 platform.platform_session and the pg session store", () => {
  const dbClock = fakeClock();
  let db: Awaited<ReturnType<typeof cloneDb>>;
  let pool: Pool;
  let h: Harness;
  let officerId: string;
  let bystanderId: string;

  beforeAll(async () => {
    requireDbReady();
    db = await cloneDb("platform_session");
    pool = db.pool;
    const roles = createPgAppRoleStore(pool);
    officerId = (await createUser(pool, "ps-officer", "ap_officer")).userId;
    bystanderId = (await createUser(pool, "ps-bystander", "ap_officer")).userId;
    await insertPosting(pool, { userId: officerId, nodeId: NODES.GUNTUR, role: "sp", from: dbClock.day(-10) });
    await roles.grant(officerId, "dopams", "INVESTIGATOR", "test");
    h = await harness(pool, dbClock, undefined, { appRoleStore: roles });
  });

  afterAll(async () => {
    await db?.drop();
  });

  it("has exactly the D-P1-3 columns with sid uuid as primary key", async () => {
    const cols = await pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'platform' AND table_name = 'platform_session' ORDER BY ordinal_position`,
    );
    expect(cols.rows.map((r) => r.column_name)).toEqual(["sid", "user_id", "created_at", "last_seen_at", "reverified_at", "revoked_at"]);
    expect(cols.rows[0].data_type).toBe("uuid");
    const pk = await pool.query<{ cols: string }>(
      `SELECT string_agg(a.attname, ',') AS cols FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
        WHERE i.indrelid = 'platform.platform_session'::regclass AND i.indisprimary`,
    );
    expect(pk.rows[0].cols).toBe("sid");
  });

  it("create / get / touch / markReverified / revoke round-trip; unknown and malformed sids are null", async () => {
    const store = createPgSessionStore(pool);
    const t0 = dbClock.now();
    const sid = await store.create(bystanderId, t0);
    expect(await store.get(sid)).toEqual({
      sid,
      userId: bystanderId,
      createdAt: t0,
      lastSeenAt: t0,
      reverifiedAt: null,
      revokedAt: null,
    });
    const t1 = new Date(t0.getTime() + 60_000);
    await store.touch(sid, t1);
    expect(await store.markReverified(sid, t1)).toBe(true);
    expect(await store.get(sid)).toMatchObject({ lastSeenAt: t1, reverifiedAt: t1, revokedAt: null });
    const t2 = new Date(t0.getTime() + 120_000);
    expect(await store.revoke(sid, t2)).toBe(true);
    expect(await store.revoke(sid, new Date(t0.getTime() + 180_000))).toBe(false);
    expect((await store.get(sid))?.revokedAt).toEqual(t2);
    expect(await store.markReverified(sid, t2)).toBe(false);
    expect(await store.get(randomUUID())).toBeNull();
    expect(await store.get("'; DROP TABLE platform.platform_session; --")).toBeNull();
  });

  it("token endpoint over Postgres: roles from platform_app_role, scope and postings from active postings; logout revokes the row", async () => {
    const cookie = await h.cookie(officerId);
    const sid = await sidOf(cookie);
    const response = await h.serve(tokenRequest(cookie, { audience: "dopams" }));
    expect(response.status).toBe(200);
    const verified = await verifyAccessToken(tokenOf(response, "dopams"), {
      audience: "dopams",
      jwks: createJwksResolver({ publicKeysJson: publicKeysJson(h.pair) })!,
      now: dbClock.now(),
    });
    expect(verified.ok).toBe(true);
    const claims = (verified as { ok: true; claims: AccessTokenClaims }).claims;
    expect(claims.roles).toEqual(["INVESTIGATOR"]);
    expect(claims.sid).toBe(sid);
    expect(claims.scope.nodes).toHaveLength(1);
    expect(claims.postings.map((p) => p.path)).toEqual(claims.scope.nodes);

    expect((await h.serve(tokenRequest(cookie, { audience: "forensic" }))).status).toBe(403);

    const out = await h.serve(new Request(`${PLATFORM}${LOGOUT_PATH}`, { method: "POST", headers: { cookie } }));
    expect(out.status).toBe(200);
    const row = await pool.query<{ revoked_at: Date | null }>("SELECT revoked_at FROM platform.platform_session WHERE sid = $1", [sid]);
    expect(row.rows[0].revoked_at).not.toBeNull();
    expect((await h.serve(tokenRequest(cookie, { audience: "dopams" }))).status).toBe(401);
  });
});
