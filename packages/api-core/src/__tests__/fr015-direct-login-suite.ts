// FR-015 WP-1/WP-4 domain-app suite, run by apps/{dopams,forensic,social-media}-api/src/__tests__/direct-login.test.ts
// (TS-FR015-INT-01 `-- direct-login`; FR-001 D-2 / CAV-008). Not a test file itself (no *.test.ts suffix).
//
// FR-015-tests: TC-006..TC-024, TC-026, TC-040..TC-048; acceptance AT-FR015-06..AT-FR015-15.
// Setup (FR-015-tests §Setup): a per-run Ed25519 key pair; only the PUBLIC JWK is exposed to the app through
// PLATFORM_TOKEN_PUBLIC_KEYS; AUTH_DIRECT_LOGIN stubbed to "false" (FR-001's test.env keeps "true" for other files).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { Socket, createServer } from "node:net";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateTestKeyPair,
  launchClaims,
  legacyHmacShapedToken,
  publicKeysJson,
  signLaunch,
  tamperPayload,
  unsignedToken,
  type TestKeyPair,
} from "../../../authz/src/__tests__/helpers";
import { isDirectLoginEnabled } from "../auth/direct-login";
import { securityConfigProblems, FATAL_DIRECT_LOGIN, FATAL_JWT_EXPIRES_IN, FATAL_PLATFORM_LOGIN_URL } from "../auth/startup-guard";
import { createAuthMiddleware, parseDurationSeconds } from "../middleware/auth-middleware";
import type { QueryFn } from "../types";

type AppId = "dopams" | "forensic" | "social-media";
type LoggerOption = boolean | { level?: string; stream?: { write: (line: string) => void } };

export interface DirectLoginSuiteConfig {
  appId: AppId;
  /** another app id, for the cross-app checks (TC-011, TC-023) */
  otherAppId: AppId;
  buildApp: (logger?: LoggerOption) => Promise<FastifyInstance>;
  query: QueryFn;
  dbReady: boolean;
  cookieName: string;
  /** the app's development JWT secret (used only when JWT_SECRET is unset), for TC-023 */
  devJwtSecret: string;
  /** apps/<app>-api directory (startup-guard child processes) */
  appDir: string;
  /** an authenticated data route reachable by the seeded admin */
  dataRoute: string;
  /** DB URL variable of this app (passed through to the "starts" child process) */
  dbUrlEnvVar: string;
}

const REPO_ROOT = resolve(__dirname, "../../../..");
const SSO = "/api/v1/auth/platform-sso";

export function runFr015DirectLoginSuite(cfg: DirectLoginSuiteConfig): void {
  const { appId } = cfg;
  let current: TestKeyPair;
  let previous: TestKeyPair;
  let foreign: TestKeyPair; // different key, same kid as `current`
  const apps: FastifyInstance[] = [];

  async function build(env: Record<string, string | undefined> = {}, logger: LoggerOption = false): Promise<FastifyInstance> {
    // Build-time configuration only: every variable is restored right after the build, so nothing leaks into the
    // next app (the JWKS resolver and the optional LDAP/OIDC routes are fixed when the app is built).
    const buildEnv: Record<string, string | undefined> = {
      PLATFORM_TOKEN_PUBLIC_KEYS: "PLATFORM_TOKEN_PUBLIC_KEYS" in env ? env.PLATFORM_TOKEN_PUBLIC_KEYS : publicKeysJson(current),
      PLATFORM_TOKEN_JWKS_URL: env.PLATFORM_TOKEN_JWKS_URL,
      ...env,
    };
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(buildEnv)) {
      saved[k] = process.env[k];
      vi.stubEnv(k, v);
    }
    process.env.VITEST = "true";
    process.env.RATE_LIMIT_MAX = "10000";
    try {
      const app = await cfg.buildApp(logger);
      await app.ready();
      apps.push(app);
      return app;
    } finally {
      for (const [k, v] of Object.entries(saved)) vi.stubEnv(k, v);
    }
  }

  const fresh = (overrides: Partial<Parameters<typeof launchClaims>[0]> = {}, aud: string = appId) =>
    signLaunch(launchClaims({ a: aud, u: "admin", j: [], postings: [], ...overrides }), { key: current.privateKey, kid: current.kid });

  const exchange = (app: FastifyInstance, token: string) =>
    app.inject({ method: "POST", url: SSO, payload: { token } });

  const errorOf = (res: { body: string }) => (JSON.parse(res.body) as { error: string }).error;
  const sessionCookie = (res: { headers: Record<string, unknown> }) =>
    String(res.headers["set-cookie"] ?? "").includes(`${cfg.cookieName}=`);

  beforeAll(async () => {
    current = await generateTestKeyPair();
    previous = await generateTestKeyPair();
    foreign = await generateTestKeyPair(current.kid);
    vi.stubEnv("AUTH_DIRECT_LOGIN", "false");
  });

  afterAll(async () => {
    for (const app of apps) await app.close().catch(() => undefined);
    vi.unstubAllEnvs();
  });

  describe(`${appId}: direct login off by default (WP-4)`, () => {
    let app: FastifyInstance;
    beforeAll(async () => {
      app = await build();
    });

    it("TC-047 GET /api/v1/auth/config is public and reports {directLogin:false, platformLoginUrl}", async () => {
      vi.stubEnv("PLATFORM_LOGIN_URL", "https://platform.example.gov/");
      const res = await app.inject({ method: "GET", url: "/api/v1/auth/config" });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ directLogin: false, platformLoginUrl: "https://platform.example.gov/" });
      vi.stubEnv("PLATFORM_LOGIN_URL", undefined);
      const fallback = JSON.parse((await app.inject({ method: "GET", url: "/api/v1/auth/config" })).body);
      expect(Object.keys(fallback).sort()).toEqual(["directLogin", "platformLoginUrl"]);
      expect(fallback.directLogin).toBe(false);
    });

    it("TC-040 / AT-FR015-13 POST /api/v1/auth/login → 403 DIRECT_LOGIN_DISABLED with the flag unset and 'false'; no cookie", async () => {
      for (const flag of [undefined, "false"]) {
        vi.stubEnv("AUTH_DIRECT_LOGIN", flag);
        const res = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "admin", password: "password" } });
        expect(res.statusCode).toBe(403);
        expect(errorOf(res)).toBe("DIRECT_LOGIN_DISABLED");
        expect(sessionCookie(res)).toBe(false);
      }
      vi.stubEnv("AUTH_DIRECT_LOGIN", "false");
    });

    it("TC-041 / AT-FR015-06 every other /api/v1/auth/* route (inventory from printRoutes, plus LDAP/OIDC when enabled) → 403", async () => {
      const ldapOidc = await build({
        LDAP_URL: "ldap://127.0.0.1:1",
        LDAP_BASE_DN: "dc=example,dc=gov",
        OIDC_ISSUER_URL: "http://127.0.0.1:1/realms/test",
      });
      for (const target of [app, ldapOidc]) {
        const inventory = routeInventory(target);
        const gated = inventory.filter((r) => !["/api/v1/auth/platform-sso", "/api/v1/auth/config", "/api/v1/auth/me", "/api/v1/auth/logout"].includes(r.url));
        expect(gated.map((r) => r.url)).toContain("/api/v1/auth/login");
        for (const route of gated) {
          const res = await target.inject({ method: route.method as "GET", url: route.url, payload: route.method === "GET" ? undefined : {} });
          expect(res.statusCode, `${route.method} ${route.url}`).toBe(403);
          expect(errorOf(res), `${route.method} ${route.url}`).toBe("DIRECT_LOGIN_DISABLED");
        }
      }
      const ldapUrls = routeInventory(ldapOidc).map((r) => r.url);
      expect(ldapUrls).toEqual(expect.arrayContaining(["/api/v1/auth/ldap/login", "/api/v1/auth/oidc/authorize", "/api/v1/auth/oidc/callback"]));
      // Encoding / case / trailing-slash variants never reach a credential route either.
      for (const url of ["/api/v1/auth/%6Cogin", "/api/v1/auth/login/", "/API/V1/AUTH/LOGIN", "/api/v1/auth/login?x=1", "/api/v1/auth/unknown-future-route"]) {
        const res = await app.inject({ method: "POST", url, payload: { username: "admin", password: "password" } });
        expect(res.statusCode, url).toBe(403);
      }
    });

    it("TC-044 isDirectLoginEnabled() ignores the flag outside development/test", () => {
      expect(isDirectLoginEnabled({ AUTH_DIRECT_LOGIN: "true", NODE_ENV: "production" })).toBe(false);
      expect(isDirectLoginEnabled({ AUTH_DIRECT_LOGIN: "true", NODE_ENV: "staging" })).toBe(false);
      expect(isDirectLoginEnabled({ AUTH_DIRECT_LOGIN: "true" })).toBe(false);
      expect(isDirectLoginEnabled({ AUTH_DIRECT_LOGIN: "TRUE", NODE_ENV: "development" })).toBe(false);
      expect(isDirectLoginEnabled({ AUTH_DIRECT_LOGIN: "true", NODE_ENV: "development" })).toBe(true);
      expect(isDirectLoginEnabled({ AUTH_DIRECT_LOGIN: "true", NODE_ENV: "test" })).toBe(true);
    });

    it("TC-024 session lifetime cap: 15m → 900, 900 → 900, 16m refused by the startup guard", () => {
      expect(parseDurationSeconds("15m")).toBe(900);
      expect(parseDurationSeconds("900")).toBe(900);
      expect(securityConfigProblems({ requiresPlatformLoginUrl: false }, { NODE_ENV: "test", JWT_EXPIRES_IN: "15m" })).toEqual([]);
      expect(securityConfigProblems({ requiresPlatformLoginUrl: false }, { NODE_ENV: "test", JWT_EXPIRES_IN: "16m" })).toEqual([FATAL_JWT_EXPIRES_IN]);
      expect(securityConfigProblems({ requiresPlatformLoginUrl: true }, { NODE_ENV: "production", PLATFORM_LOGIN_URL: "https://p/" })).toEqual([]);
    });
  });

  describe(`${appId}: platform SSO exchange (WP-1)`, () => {
    let app: FastifyInstance;
    const logLines: string[] = [];
    beforeAll(async () => {
      app = await build({}, { level: "info", stream: { write: (line: string) => void logLines.push(line) } });
    });

    it.skipIf(!cfg.dbReady)("TC-006 / TC-048 / AT-FR015-07 valid token → 200 + session; /me = mapped user; iss = aud = app, ≤ 900 s, scope copied; data route works", async () => {
      const posting = { path: "ap.guntur", rank: "SP", rank_level: 4 as const, designation: "Superintendent of Police, Guntur" };
      const token = await fresh({ j: ["ap.guntur"], postings: [posting] });
      const res = await exchange(app, token);
      expect(res.statusCode).toBe(200);
      expect(sessionCookie(res)).toBe(true);
      const body = JSON.parse(res.body) as { token?: string; user: { username: string; roles: string[] } };
      expect(body.user.username).toBe("admin");
      // AM-P05-M2 (P12): cookie-only session — no token in the JSON; HttpOnly + SameSite=Strict cookie carries it.
      expect(body).not.toHaveProperty("token");
      expect(res.body).not.toMatch(/eyJ[A-Za-z0-9_-]+\./);
      const setCookie = String(res.headers["set-cookie"]);
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/SameSite=Strict/i);
      const sessionToken = decodeURIComponent(setCookie.split(";")[0].slice(cfg.cookieName.length + 1));
      const session = jwt.decode(sessionToken) as Record<string, unknown> & { iat: number; exp: number };
      expect(session.iss).toBe(appId);
      expect(session.aud).toBe(appId);
      expect(session.exp - session.iat).toBeLessThanOrEqual(900);
      expect(session.scopePaths).toEqual(["ap.guntur"]);
      expect(session.postings).toEqual([posting]);

      const cookie = String(res.headers["set-cookie"]).split(";")[0];
      const me = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie } });
      expect(me.statusCode).toBe(200);
      expect(JSON.parse(me.body).user).toMatchObject({ scopePaths: ["ap.guntur"] });

      const data = await app.inject({ method: "GET", url: cfg.dataRoute, headers: { authorization: `Bearer ${sessionToken}` } });
      expect(data.statusCode, cfg.dataRoute).toBe(200);

      // TC-042: logout is reachable with direct login off.
      const logout = await app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { authorization: `Bearer ${sessionToken}` }, payload: {} });
      expect(logout.statusCode).toBe(200);

      // TC-026: the token never appears in a log line; the jti does.
      const jti = (jwt.decode(token) as { jti: string }).jti;
      expect(logLines.some((l) => l.includes(token) || l.includes(token.split(".")[2]))).toBe(false);
      expect(logLines.some((l) => l.includes(jti) && l.includes("platform_sso"))).toBe(true);
    });

    it.skipIf(!cfg.dbReady)("TC-007 / AT-FR015-08 replay → 401 PLATFORM_SSO_TOKEN_REPLAYED, no cookie", async () => {
      const token = await fresh();
      expect((await exchange(app, token)).statusCode).toBe(200);
      const again = await exchange(app, token);
      expect(again.statusCode).toBe(401);
      expect(errorOf(again)).toBe("PLATFORM_SSO_TOKEN_REPLAYED");
      expect(sessionCookie(again)).toBe(false);
    });

    it.skipIf(!cfg.dbReady)("TC-008 five parallel exchanges of one token → exactly one 200, four REPLAYED, one nonce row", async () => {
      const token = await fresh();
      const nonce = (jwt.decode(token) as { n: string }).n;
      const results = await Promise.all(Array.from({ length: 5 }, () => exchange(app, token)));
      expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
      const refused = results.filter((r) => r.statusCode === 401);
      expect(refused).toHaveLength(4);
      for (const r of refused) expect(errorOf(r)).toBe("PLATFORM_SSO_TOKEN_REPLAYED");
      const rows = await cfg.query("SELECT count(*)::int AS n FROM sso_launch_nonce WHERE nonce = $1", [nonce]);
      expect(rows.rows[0].n).toBe(1);
    });
  });

  describe(`${appId}: refused launch tokens (WP-1)`, () => {
    // The exchange is limited to 10 requests per minute per IP (TC-022), so every case group gets its own app.
    let app: FastifyInstance;
    beforeEach(async () => {
      app = await build();
    });

    it("TC-009 / TC-011 / TC-012 / TC-013 / TC-014 / TC-015 / TC-020 / AT-FR015-09 / AT-FR015-12 → 401 PLATFORM_SSO_TOKEN_INVALID, never 500, no cookie", async () => {
      const now = Date.now();
      const valid = launchClaims({ a: appId, u: "admin" });
      const cases: Array<[string, string]> = [
        ["expired by 6 s", await fresh({ e: now - 6000 })],
        ["wrong audience", await fresh({}, cfg.otherAppId)],
        ["tampered payload", tamperPayload(await fresh())],
        ["HS256", await signLaunch(valid, { key: new TextEncoder().encode("any-shared-secret-value-0123456789"), kid: current.kid, alg: "HS256" })],
        ["legacy HMAC format", legacyHmacShapedToken(valid as unknown as Record<string, unknown>)],
        ["alg none", unsignedToken({ ...valid, iss: "platform-api", aud: appId, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 60, jti: valid.n })],
        ["missing kid", await signLaunch(valid, { key: current.privateKey, kid: null })],
        ["unknown kid", await signLaunch(valid, { key: current.privateKey, kid: "unknown-kid" })],
        ["foreign key, same kid", await signLaunch(valid, { key: foreign.privateKey, kid: current.kid })],
      ];
      const full = await fresh();
      cases.push(["truncated to 40 chars", full.slice(0, 40)], ["truncated to half", full.slice(0, Math.floor(full.length / 2))]);
      for (const [index, [label, token]] of cases.entries()) {
        if (index > 0 && index % 10 === 0) app = await build();
        const res = await exchange(app, token);
        expect(res.statusCode, label).toBe(401);
        expect(errorOf(res), label).toBe("PLATFORM_SSO_TOKEN_INVALID");
        expect(sessionCookie(res), label).toBe(false);
      }
    });

    it.skipIf(!cfg.dbReady)("TC-010 expired by 4 s → 200 (5 s clock tolerance)", async () => {
      const res = await exchange(app, await fresh({ e: Date.now() - 4000 }));
      expect(res.statusCode).toBe(200);
    });

    it.skipIf(!cfg.dbReady)("TC-017 / AT-FR015-10 unmapped subject → 403 PLATFORM_SSO_NO_LOCAL_USER; user count unchanged; nonce consumed", async () => {
      const before = (await cfg.query("SELECT count(*)::int AS n FROM user_account")).rows[0].n;
      const token = await fresh({ u: `ghost-${randomUUID()}` });
      const res = await exchange(app, token);
      expect(res.statusCode).toBe(403);
      expect(errorOf(res)).toBe("PLATFORM_SSO_NO_LOCAL_USER");
      expect(sessionCookie(res)).toBe(false);
      const after = (await cfg.query("SELECT count(*)::int AS n FROM user_account")).rows[0].n;
      expect(after).toBe(before);
      const nonce = (jwt.decode(token) as { n: string }).n;
      expect((await cfg.query("SELECT count(*)::int AS n FROM sso_launch_nonce WHERE nonce = $1", [nonce])).rows[0].n).toBe(1);
      // replay of the unmapped token is a replay, not a second mapping attempt
      expect(errorOf(await exchange(app, token))).toBe("PLATFORM_SSO_TOKEN_REPLAYED");
    });

    it("TC-021 body validation: {}, {token:'x'}, extra property → 400 VALIDATION_ERROR", async () => {
      const token = await fresh();
      for (const payload of [{}, { token: "x" }, { token, extra: 1 }]) {
        const res = await app.inject({ method: "POST", url: SSO, payload });
        expect(res.statusCode, JSON.stringify(Object.keys(payload))).toBe(400);
        expect(errorOf(res)).toBe("VALIDATION_ERROR");
      }
    });

    it("TC-023 a session JWT from another app (same secret forced) and a legacy session without iss/aud → 401 INVALID_TOKEN", async () => {
      const mint = (otherAppId?: string) =>
        createAuthMiddleware({ cookieName: "x", defaultDevSecret: cfg.devJwtSecret, queryFn: cfg.query, ...(otherAppId ? { appId: otherAppId } : {}) })
          .generateToken({ user_id: randomUUID(), user_type: "OFFICER", roles: ["ADMINISTRATOR"], unit_id: null });
      for (const token of [mint(cfg.otherAppId), mint()]) {
        const res = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { authorization: `Bearer ${token}` } });
        expect(res.statusCode).toBe(401);
        expect(errorOf(res)).toBe("INVALID_TOKEN");
      }
    });
  });

  describe(`${appId}: JWKS configuration (WP-1)`, () => {
    it.skipIf(!cfg.dbReady)("TC-016 rotation: previous kid accepted while published, refused after removal", async () => {
      const both = await build({ PLATFORM_TOKEN_PUBLIC_KEYS: publicKeysJson(current, previous) });
      const token = await signLaunch(launchClaims({ a: appId, u: "admin" }), { key: previous.privateKey, kid: previous.kid });
      expect((await exchange(both, token)).statusCode).toBe(200);
      const after = await build({ PLATFORM_TOKEN_PUBLIC_KEYS: publicKeysJson(current) });
      const later = await signLaunch(launchClaims({ a: appId, u: "admin" }), { key: previous.privateKey, kid: previous.kid });
      const res = await exchange(after, later);
      expect(res.statusCode).toBe(401);
      expect(errorOf(res)).toBe("PLATFORM_SSO_TOKEN_INVALID");
    });

    it("TC-018 / AT-FR015-11 neither PLATFORM_TOKEN_JWKS_URL nor PLATFORM_TOKEN_PUBLIC_KEYS → 503 PLATFORM_SSO_NOT_CONFIGURED, no session", async () => {
      const unconfigured = await build({ PLATFORM_TOKEN_PUBLIC_KEYS: undefined, PLATFORM_TOKEN_JWKS_URL: undefined });
      const res = await exchange(unconfigured, await fresh());
      expect(res.statusCode).toBe(503);
      expect(errorOf(res)).toBe("PLATFORM_SSO_NOT_CONFIGURED");
      expect(sessionCookie(res)).toBe(false);
    });

    it("TC-019 JWKS URL unreachable with no cached key → 503 PLATFORM_SSO_NOT_CONFIGURED", async () => {
      const port = await closedPort();
      const unreachable = await build({ PLATFORM_TOKEN_PUBLIC_KEYS: undefined, PLATFORM_TOKEN_JWKS_URL: `http://127.0.0.1:${port}/api/v1/platform/.well-known/jwks.json` });
      const res = await exchange(unreachable, await fresh());
      expect(res.statusCode).toBe(503);
      expect(errorOf(res)).toBe("PLATFORM_SSO_NOT_CONFIGURED");
    });

    it("TC-022 exchange rate limit: the 11th exchange within a minute from one IP → 429 RATE_LIMITED", async () => {
      const limited = await build();
      const statuses: number[] = [];
      let last: { body: string } | null = null;
      for (let i = 0; i < 11; i += 1) {
        const res = await limited.inject({ method: "POST", url: SSO, payload: { token: "x".repeat(20) } });
        statuses.push(res.statusCode);
        last = res;
      }
      expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
      expect(statuses[10]).toBe(429);
      expect(errorOf(last!)).toBe("RATE_LIMITED");
    });
  });

  describe(`${appId}: development direct login (WP-4)`, () => {
    it.skipIf(!cfg.dbReady)("TC-043 / AT-FR015-14 AUTH_DIRECT_LOGIN=true with NODE_ENV=test → login 200 + session", async () => {
      const app = await build();
      vi.stubEnv("AUTH_DIRECT_LOGIN", "true");
      vi.stubEnv("NODE_ENV", "test");
      try {
        const res = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "admin", password: "password" } });
        expect(res.statusCode).toBe(200);
        expect(sessionCookie(res)).toBe(true);
        const session = jwt.decode(JSON.parse(res.body).token) as { iss: string; aud: string };
        expect([session.iss, session.aud]).toEqual([appId, appId]);
      } finally {
        vi.stubEnv("AUTH_DIRECT_LOGIN", "false");
      }
    });
  });

  describe(`${appId}: startup guard (AMB-21, D-8)`, () => {
    const tsx = join(REPO_ROOT, "node_modules/.bin/tsx");
    const entry = join(cfg.appDir, "src/index.ts");

    it.skipIf(!existsSync(tsx))("TC-045 / TC-046 / AT-FR015-15 refuses to start (exit 1, FATAL line, no port) when misconfigured", async () => {
      const port = await closedPort();
      const cases: Array<[Record<string, string>, string]> = [
        [{ NODE_ENV: "production", AUTH_DIRECT_LOGIN: "true", PLATFORM_LOGIN_URL: "https://p/" }, FATAL_DIRECT_LOGIN],
        [{ NODE_ENV: "staging", AUTH_DIRECT_LOGIN: "true" }, FATAL_DIRECT_LOGIN],
        [{ AUTH_DIRECT_LOGIN: "true" }, FATAL_DIRECT_LOGIN],
        [{ NODE_ENV: "production" }, FATAL_PLATFORM_LOGIN_URL],
        [{ NODE_ENV: "test", JWT_EXPIRES_IN: "16m" }, FATAL_JWT_EXPIRES_IN],
      ];
      for (const [env, fatal] of cases) {
        const run = await runEntry(tsx, entry, { ...env, PORT: String(port) }, null, 60_000);
        expect(run.code, JSON.stringify(env)).toBe(1);
        expect(run.stderr, JSON.stringify(env)).toContain(fatal);
        expect(await isListening(port)).toBe(false);
      }
    }, 300_000);

    it.skipIf(!existsSync(tsx) || !cfg.dbReady)("TC-045 with NODE_ENV=development and AUTH_DIRECT_LOGIN=true the service starts", async () => {
      const port = await closedPort();
      const run = await runEntry(
        tsx,
        entry,
        { NODE_ENV: "development", AUTH_DIRECT_LOGIN: "true", PORT: String(port), [cfg.dbUrlEnvVar]: process.env[cfg.dbUrlEnvVar] ?? "" },
        "listening",
        60_000,
      );
      expect(run.stderr).not.toContain("FATAL");
      expect(run.stdout).toContain("[AUTH] direct_login=true node_env=development");
      expect(run.matched).toBe(true);
    }, 120_000);
  });
}

function routeInventory(app: FastifyInstance): Array<{ method: string; url: string }> {
  // printRoutes() prints a tree ("├── /api/v1/auth/ldap (POST)" then "│   └── /login (POST)"); rebuild full paths
  // from the indentation (4 characters per level).
  const text = app.printRoutes({ commonPrefix: false });
  const stack: string[] = [];
  const routes: Array<{ method: string; url: string }> = [];
  for (const line of text.split("\n")) {
    const m = /^([│├└─\s]*)(\/\S*)(?: \(([A-Z, ]+)\))?/.exec(line);
    if (!m) continue;
    const depth = Math.round([...m[1]].length / 4);
    stack.length = depth;
    stack[depth] = m[2];
    const url = stack.join("");
    if (!m[3] || !url.startsWith("/api/v1/auth/")) continue;
    for (const method of m[3].split(",").map((s) => s.trim())) {
      if (method === "HEAD" || method === "OPTIONS") continue;
      routes.push({ method, url });
    }
  }
  return routes;
}

function closedPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function isListening(port: number): Promise<boolean> {
  return new Promise((resolveListening) => {
    const socket = new Socket();
    socket.once("connect", () => {
      socket.destroy();
      resolveListening(true);
    });
    socket.once("error", () => resolveListening(false));
    socket.connect(port, "127.0.0.1");
  });
}

/** Runs the service entry point; resolves on exit, or (when `until` is given) as soon as stdout contains it. */
function runEntry(
  tsx: string,
  entry: string,
  env: Record<string, string>,
  until: string | null,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string; matched: boolean }> {
  return new Promise((resolveRun) => {
    const child = spawn(tsx, [entry], {
      cwd: resolve(entry, "../.."),
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_SSL: "false", ...env },
    });
    let stdout = "";
    let stderr = "";
    let matched = false;
    const done = (code: number | null) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr, matched });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      if (until && !matched && stdout.toLowerCase().includes(until.toLowerCase())) {
        matched = true;
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("exit", (code) => done(code));
  });
}
