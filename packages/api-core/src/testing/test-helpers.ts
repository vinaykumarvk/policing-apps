import { FastifyInstance } from "fastify";
import { accessTokenCookieName } from "@policing-platform/authz";
import type { QueryFn } from "../types";
import { ensureTestPlatformKey, mintTestAccessToken, type TestAccessTokenInput } from "./platform-token";

export interface TestHelperConfig {
  buildApp: (logger?: boolean) => Promise<FastifyInstance>;
  dbUrlEnvVar: string;
  defaultDbUrl: string;
  /** The domain's platform audience (D-P1-1); authInject sends the token as the pp_at_<audience> cookie. */
  audience: string;
  /** The domain's query function; getAuthToken reads the actor and its domain roles from it. */
  queryFn: QueryFn;
}

/** Re-mint a test token after this many seconds so long suites never hit the 300 s token lifetime. */
const REMINT_AFTER_S = 200;

const ACTOR_SQL =
  "SELECT ua.user_id, ua.username, " +
  "COALESCE(array_agg(r.role_key) FILTER (WHERE r.role_key IS NOT NULL), '{}') AS roles " +
  "FROM user_account ua LEFT JOIN user_role ur ON ur.user_id = ua.user_id LEFT JOIN role r ON r.role_id = ur.role_id " +
  "WHERE ua.username = $1 AND ua.is_active = TRUE GROUP BY ua.user_id, ua.username";

export function createTestHelpers(config: TestHelperConfig) {
  const { buildApp, dbUrlEnvVar, defaultDbUrl, audience, queryFn } = config;
  const cookieName = accessTokenCookieName(audience);
  const minted = new Map<string, { input: TestAccessTokenInput; mintedAt: number; current: string }>();

  async function buildTestApp(): Promise<FastifyInstance> {
    process.env.VITEST = "true";
    process.env[dbUrlEnvVar] = process.env[dbUrlEnvVar] || defaultDbUrl;
    process.env.RATE_LIMIT_MAX = "10000";
    await ensureTestPlatformKey();
    const app = await buildApp(false);
    await app.ready();
    return app;
  }

  /** Mints a platform access token for `input` and remembers it so authInject can refresh it. */
  async function mintToken(input: Omit<TestAccessTokenInput, "audience">): Promise<string> {
    const full = { ...input, audience };
    const token = await mintTestAccessToken(full);
    minted.set(token, { input: full, mintedAt: Date.now(), current: token });
    return token;
  }

  /**
   * Platform access token for an active seeded actor: sub = user_account.user_id, roles = the actor's domain roles
   * (what platform_app_role carries in a deployment). The second argument is ignored (kept for call-site shape).
   */
  async function getAuthToken(app: FastifyInstance, username = "admin", _unused?: string): Promise<string> {
    void app;
    return tokenFor(username);
  }

  /** As getAuthToken, with extra claims (e.g. stepupAt, roles, tenant/nodes) over the actor's defaults. */
  async function tokenFor(
    username: string,
    extra: Partial<Omit<TestAccessTokenInput, "audience" | "sub" | "username">> = {},
  ): Promise<string> {
    const res = await queryFn(ACTOR_SQL, [username]);
    const row = res.rows[0];
    if (!row) throw new Error(`getAuthToken: no active actor ${username}`);
    return mintToken({ sub: row.user_id, username: row.username, roles: row.roles ?? [], ...extra });
  }

  async function freshToken(token: string): Promise<string> {
    const entry = minted.get(token);
    if (!entry) return token;
    if (Date.now() - entry.mintedAt > REMINT_AFTER_S * 1000) {
      entry.current = await mintTestAccessToken(entry.input);
      entry.mintedAt = Date.now();
    }
    return entry.current;
  }

  async function authInject(
    app: FastifyInstance,
    token: string,
    opts: {
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      url: string;
      payload?: Record<string, unknown> | string;
    },
  ) {
    return app.inject({
      method: opts.method,
      url: opts.url,
      cookies: { [cookieName]: await freshToken(token) },
      ...(opts.payload !== undefined ? { payload: opts.payload } : {}),
    });
  }

  async function isDatabaseReady(_app?: FastifyInstance): Promise<boolean> {
    try {
      const res = await queryFn("SELECT 1 FROM user_account WHERE username = 'admin' AND is_active = TRUE LIMIT 1");
      return (res.rowCount ?? 0) > 0;
    } catch {
      return false;
    }
  }

  return { buildTestApp, getAuthToken, tokenFor, mintToken, authInject, isDatabaseReady, cookieName };
}
