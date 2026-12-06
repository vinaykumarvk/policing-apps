// PPB-003 (amendment AM-PPB003) domain-app suite, run by apps/{dopams,forensic,social-media}-api/src/__tests__/cookie-only.test.ts.
// Not a test file itself (no *.test.ts suffix).
//
// Browser sessions are cookie-only on every domain route: the app-local session JWT is accepted only from the app's
// session cookie; `Authorization: Bearer <session>` is refused with 401 SESSION_COOKIE_REQUIRED (also when the cookie
// is sent alongside). The platform delegation token on /api/v1/ai-outputs* (createDelegationAuth, which runs before the
// session middleware) keeps working. Sessions are real platform-SSO exchanges with per-run Ed25519 keys.
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createLocalUser,
  delegationToken,
  generateTestKeyPair,
  posting,
  publicKeysJson,
  ssoSession,
  type TestKeyPair,
} from "../../../ai-signoff/src/testing/domain-fixtures";
import type { QueryFn } from "../types";

type AppId = "dopams" | "forensic" | "social-media";

export interface CookieOnlySuiteConfig {
  appId: AppId;
  cookieName: string;
  buildApp: (logger?: boolean) => Promise<FastifyInstance>;
  query: QueryFn;
  dbReady: boolean;
  /** an authenticated data route reachable by the seeded admin */
  dataRoute: string;
  /** local role keys that may list /api/v1/ai-outputs in this app */
  signerRoles: string[];
}

const DISTRICT = "ap.rng_guntur.dst_2814";
const AI_OUTPUTS = "/api/v1/ai-outputs?limit=5";

export function runCookieOnlySuite(cfg: CookieOnlySuiteConfig): void {
  const { appId, cookieName } = cfg;
  let pair: TestKeyPair;
  let app: FastifyInstance;
  let admin: string;
  let officer: { username: string; session: string };

  const errorOf = (res: { body: string }) => (JSON.parse(res.body) as { error?: string }).error;
  const viaCookie = (token: string, url: string) => app.inject({ method: "GET", url, cookies: { [cookieName]: token } });
  const viaBearer = (token: string, url: string) => app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });

  beforeAll(async () => {
    if (!cfg.dbReady) return;
    pair = await generateTestKeyPair();
    vi.stubEnv("PLATFORM_TOKEN_PUBLIC_KEYS", publicKeysJson(pair));
    process.env.VITEST = "true";
    process.env.RATE_LIMIT_MAX = "10000";
    app = await cfg.buildApp(false);
    await app.ready();
    admin = await ssoSession(app, pair, { appId, cookieName, username: "admin", postings: [posting(DISTRICT)] });
    const u = await createLocalUser(cfg.query, { prefix: `ppb003-${appId}`, roleKeys: cfg.signerRoles });
    officer = { username: u.username, session: await ssoSession(app, pair, { appId, cookieName, username: u.username, postings: [posting(DISTRICT)] }) };
  });

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`${appId}: cookie-only sessions (PPB-003, AM-PPB003)`, () => {
    it.skipIf(!cfg.dbReady)("data route: session cookie → 200; the same session JWT as Authorization: Bearer → 401 SESSION_COOKIE_REQUIRED", async () => {
      const ok = await viaCookie(admin, cfg.dataRoute);
      expect(ok.statusCode, ok.body).toBe(200);
      const bearer = await viaBearer(admin, cfg.dataRoute);
      expect(bearer.statusCode).toBe(401);
      expect(errorOf(bearer)).toBe("SESSION_COOKIE_REQUIRED");
    });

    it.skipIf(!cfg.dbReady)("cookie and Bearer together → 401 SESSION_COOKIE_REQUIRED (the header is never accepted)", async () => {
      const res = await app.inject({
        method: "GET",
        url: cfg.dataRoute,
        cookies: { [cookieName]: admin },
        headers: { authorization: `Bearer ${admin}` },
      });
      expect(res.statusCode).toBe(401);
      expect(errorOf(res)).toBe("SESSION_COOKIE_REQUIRED");
    });

    it.skipIf(!cfg.dbReady)("/api/v1/auth/me: cookie → 200; Bearer → 401 SESSION_COOKIE_REQUIRED", async () => {
      expect((await viaCookie(admin, "/api/v1/auth/me")).statusCode).toBe(200);
      const bearer = await viaBearer(admin, "/api/v1/auth/me");
      expect(bearer.statusCode).toBe(401);
      expect(errorOf(bearer)).toBe("SESSION_COOKIE_REQUIRED");
    });

    it.skipIf(!cfg.dbReady)("/api/v1/ai-outputs: session cookie authenticates; session as Bearer → 401 SESSION_COOKIE_REQUIRED; delegation token as Bearer → 200", async () => {
      // The cookie session passes the auth middleware; the route then applies its own reader rule (SR-NODE-DESC: a
      // session needs an officer role template, which these local role keys are not) → 403 FORBIDDEN, never a 401.
      const cookie = await viaCookie(officer.session, AI_OUTPUTS);
      expect(cookie.statusCode, cookie.body).toBe(403);
      expect(errorOf(cookie)).toBe("FORBIDDEN");
      const bearer = await viaBearer(officer.session, AI_OUTPUTS);
      expect(bearer.statusCode).toBe(401);
      expect(errorOf(bearer)).toBe("SESSION_COOKIE_REQUIRED");
      const dlg = await delegationToken(pair, { aud: appId, username: officer.username, postings: [posting(DISTRICT)] });
      const delegated = await viaBearer(dlg, AI_OUTPUTS);
      expect(delegated.statusCode, delegated.body).toBe(200);
    });

    it.skipIf(!cfg.dbReady)("a delegation token stays confined to /api/v1/ai-outputs* → 403 DELEGATION_TOKEN_AUDIENCE elsewhere", async () => {
      const dlg = await delegationToken(pair, { aud: appId, username: officer.username, postings: [posting(DISTRICT)] });
      const res = await viaBearer(dlg, cfg.dataRoute);
      expect(res.statusCode).toBe(403);
      expect(errorOf(res)).toBe("DELEGATION_TOKEN_AUDIENCE");
    });

    it.skipIf(!cfg.dbReady)("public routes ignore a Bearer header (GET /api/v1/auth/config → 200)", async () => {
      const res = await viaBearer(admin, "/api/v1/auth/config");
      expect(res.statusCode).toBe(200);
    });
  });
}
