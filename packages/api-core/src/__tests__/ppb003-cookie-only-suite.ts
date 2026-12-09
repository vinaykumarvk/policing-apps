// Domain credential-transport suite, run by apps/{dopams,forensic,social-media}-api/src/__tests__/cookie-only.test.ts.
// Not a test file itself (no *.test.ts suffix).
//
// ADR-006 P1-05 (D-P1-2): the domain accepts a platform access token (at+jwt, aud = the app) from its pp_at_<aud>
// cookie or as Authorization: Bearer; the app-local cookie-only session of AM-PPB003 is superseded. The platform
// delegation token on /api/v1/ai-outputs* (createDelegationAuth, which runs before the access-token middleware) keeps
// working and stays confined to that path. Tokens are signed with a per-run Ed25519 key.
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accessTokenCookieName } from "@policing-platform/authz";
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
  const { appId } = cfg;
  const cookieName = accessTokenCookieName(appId);
  let pair: TestKeyPair;
  let app: FastifyInstance;
  let admin: string;
  let officer: { username: string; session: string };

  const errorOf = (res: { body: string }) => {
    const e = (JSON.parse(res.body) as { error?: string | { code?: string } }).error;
    return typeof e === "object" && e ? e.code : e;
  };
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
    admin = await ssoSession(app, pair, { appId, query: cfg.query, username: "admin", postings: [posting(DISTRICT)] });
    const u = await createLocalUser(cfg.query, { prefix: `ppb003-${appId}`, roleKeys: cfg.signerRoles });
    officer = { username: u.username, session: await ssoSession(app, pair, { appId, query: cfg.query, username: u.username, postings: [posting(DISTRICT)] }) };
  });

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`${appId}: platform access-token transport (ADR-006 D-P1-2)`, () => {
    it.skipIf(!cfg.dbReady)(`data route: ${cookieName} cookie → 200; the same token as Authorization: Bearer → 200`, async () => {
      const ok = await viaCookie(admin, cfg.dataRoute);
      expect(ok.statusCode, ok.body).toBe(200);
      const bearer = await viaBearer(admin, cfg.dataRoute);
      expect(bearer.statusCode, bearer.body).toBe(200);
    });

    it.skipIf(!cfg.dbReady)("/api/v1/auth/me: cookie → 200 with the token identity", async () => {
      const res = await viaCookie(admin, "/api/v1/auth/me");
      expect(res.statusCode, res.body).toBe(200);
      expect(JSON.parse(res.body).user.username).toBe("admin");
    });

    it.skipIf(!cfg.dbReady)("/api/v1/ai-outputs: the access-token cookie authenticates; a delegation token as Bearer → 200", async () => {
      // The cookie passes the auth middleware; the route then applies its own reader rule (SR-NODE-DESC: a session
      // needs an officer role template, which these local role keys are not) → 403 FORBIDDEN, never a 401.
      const cookie = await viaCookie(officer.session, AI_OUTPUTS);
      expect(cookie.statusCode, cookie.body).toBe(403);
      expect(errorOf(cookie)).toBe("FORBIDDEN");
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

    it.skipIf(!cfg.dbReady)("public routes ignore a Bearer header (GET /health → 200)", async () => {
      const res = await viaBearer(admin, "/health");
      expect(res.statusCode).toBe(200);
    });
  });
}
