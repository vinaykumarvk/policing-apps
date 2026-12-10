// ADR-006 Phase 1, P1-08: cross-service single sign-on contract (D-P1-1 audiences, D-P1-2 pp_at_<aud> transport,
// D-P1-3 platform-held session and revoking logout).
//
// One platform login (password + TOTP) is followed by token requests for the four in-repo domains - dopams, forensic,
// social-media and kavach - on the same platform session cookie. Each domain API is then built in-process from its own
// build function (buildApp / buildKavachApp) with the platform JWKS of this run, and GET /api/v1/auth/me answers 200
// for the same platform subject, with no second login anywhere. After the platform logout the token endpoint refuses.
//
// No live database: the domain apps get stub query functions / pools (the actor upsert answers like an empty
// user_account), and platform-api uses the in-memory identity, session and role stores. Signing keys are generated per
// run (G-P1-005); the TOTP secret is the public RFC 6238 test vector (fr015-helpers).
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ACCESS_TOKEN_TYP,
  createJwksResolver,
  verifyAccessToken,
  type AccessTokenClaims,
  type JwksResolver,
} from "../../../../packages/authz/src";
import { platformSubToActorId } from "../../../../packages/api-core/src/auth/platform-token-auth";
import { generateTestKeyPair, publicKeysJson, type TestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import type { AppRoleStore } from "../auth/app-role-store";
import { createAuthGateway, type AuthGateway } from "../auth/gateway";
import { gatewayOptionsFromEnv } from "../auth/gateway-env";
import { createInMemorySessionStore } from "../auth/session-store";
import { LOGOUT_PATH, TOKEN_PATH } from "../auth/token-routes";
import { NOW, PASSWORD, SESSION_SECRET, cookieOf, currentCode, loginRequest, personaStore } from "./fr015-helpers";

// ---------------------------------------------------------------- stub databases (hoisted for vi.mock)
const stub = vi.hoisted(() => {
  /** SQL seen by the domain stubs, per domain (proves the actor upsert ran without a database). */
  const seen: Record<string, string[]> = {};
  /** A query function that behaves like an empty, writable user_account (D-P1-8 username-mapped upsert). */
  function queryFn(domain: string) {
    return async (text: string, params: unknown[] = []) => {
      (seen[domain] ??= []).push(text);
      if (/^\s*INSERT INTO user_account\b/i.test(text)) {
        return { rows: [{ user_id: params[0], user_type: null, unit_id: null }], rowCount: 1 };
      }
      // Shared rate-limit counter (kavach.rate_limit_counter): first hit of a fresh window.
      if (/RETURNING hits\b/.test(text)) return { rows: [{ hits: 1, ttl_ms: 60_000 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    };
  }
  /** A pg Pool look-alike for kavach (kavach DB and CCTNS query DB). */
  function pool(domain: string) {
    const q = queryFn(domain);
    return {
      query: (text: string | { text: string }, params?: unknown[]) => q(typeof text === "string" ? text : text.text, params),
      connect: async () => ({ query: q, release: () => undefined }),
      end: async () => undefined,
      on: () => undefined,
    };
  }
  return { seen, queryFn, pool };
});

function dbModule(domain: string) {
  const query = stub.queryFn(domain);
  return {
    query,
    pool: { query, end: async () => undefined, on: () => undefined },
    getClient: async () => ({ query, release: () => undefined }),
  };
}
vi.mock("../../../dopams-api/src/db", () => dbModule("dopams"));
vi.mock("../../../forensic-api/src/db", () => dbModule("forensic"));
vi.mock("../../../social-media-api/src/db", () => dbModule("social-media"));

// ---------------------------------------------------------------- platform side
const PLATFORM = "http://platform";
const DOMAINS = ["dopams", "forensic", "social-media", "kavach"] as const;
type Domain = (typeof DOMAINS)[number];

const USERNAME = "forensic_analyst";
const USER_ID = `user-${USERNAME}`;
/** The domain actor id the username-mapped upsert inserts for USER_ID (api-core platformSubToActorId). */
const ACTOR_ID = platformSubToActorId(USER_ID);

/** Platform-held roles (D-P1-4): the officer holds a role in each of the four domains. */
const ROLES: Record<Domain, string[]> = {
  dopams: ["ANALYST"],
  forensic: ["FORENSIC_ANALYST"],
  "social-media": ["VIEWER"],
  kavach: ["ap_officer"],
};
const appRoles: AppRoleStore = {
  listRolesFor: async (userId, audience) => (userId === USER_ID ? [...(ROLES[audience as Domain] ?? [])] : []),
  listGrants: async () => {
    throw new Error("not used");
  },
  grant: async () => {
    throw new Error("not used");
  },
  revoke: async () => {
    throw new Error("not used");
  },
};

let pair: TestKeyPair;
let jwks: JwksResolver;
let gateway: AuthGateway;
const apps = {} as Record<Domain, FastifyInstance>;
const savedEnv = { ...process.env };

const errorCode = async (response: Response | null) =>
  ((await response!.clone().json()) as { error?: { code?: string } }).error?.code;

function tokenOf(response: Response | null, audience: string): string {
  const line = (response?.headers.getSetCookie() ?? []).find((c) => c.startsWith(`pp_at_${audience}=`));
  expect(line, `pp_at_${audience} cookie`).toBeDefined();
  return line!.split(";")[0].slice(`pp_at_${audience}=`.length);
}

const requestToken = (cookie: string, audience: string) =>
  gateway.handleAuthRoute(
    new Request(`${PLATFORM}${TOKEN_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ audience }),
    }),
  );

const logout = (cookie: string) =>
  gateway.handleAuthRoute(new Request(`${PLATFORM}${LOGOUT_PATH}`, { method: "POST", headers: { cookie } }));

/** Each domain API built in-process by its own build function, trusting only this run's platform JWKS. */
async function buildDomainApps(): Promise<void> {
  const { buildApp: buildDopams } = await import("../../../dopams-api/src/app");
  const { buildApp: buildForensic } = await import("../../../forensic-api/src/app");
  const { buildApp: buildSocialMedia } = await import("../../../social-media-api/src/app");
  const { buildKavachApp } = await import("../../../kavach-api/src/app");
  const { createMemoryObjectStore } = await import("../../../kavach-api/src/storage/object-store");

  apps.dopams = await buildDopams(false);
  apps.forensic = await buildForensic(false);
  apps["social-media"] = await buildSocialMedia(false);
  apps.kavach = await buildKavachApp(
    {
      mode: "api",
      nodeEnv: "test",
      port: 0,
      kavachDatabaseUrl: "postgres://stub/kavach",
      queryDatabaseUrl: "postgres://stub/cctns",
      queryStatementTimeoutMs: 10000,
      dictionaryTtlSeconds: 600,
      imagePolicy: "testing",
      platformTokenJwksCacheSeconds: 300,
    } as never,
    {
      logger: false,
      now: () => NOW,
      jwks,
      kavachPool: stub.pool("kavach") as never,
      queryPool: stub.pool("kavach") as never,
      objectStore: createMemoryObjectStore(),
    },
  );
  for (const d of DOMAINS) await apps[d].ready();
}

beforeAll(async () => {
  // The four apps run in this one process: the domain token checks use the platform clock of this suite.
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  pair = await generateTestKeyPair();
  jwks = createJwksResolver({ publicKeysJson: publicKeysJson(pair) })!;
  // Domain verifiers read the platform JWKS from the environment when their app is built (platformJwksFromEnv).
  process.env.PLATFORM_TOKEN_PUBLIC_KEYS = publicKeysJson(pair);
  delete process.env.PLATFORM_TOKEN_JWKS_URL;
  process.env.NODE_ENV = "test";

  gateway = createAuthGateway(
    await gatewayOptionsFromEnv(
      {
        PLATFORM_SESSION_SECRET: SESSION_SECRET,
        PLATFORM_TOKEN_SIGNING_KEY: await pair.privateJwkJson(),
        PLATFORM_APP_ORIGINS: "https://police-dopams.example.org",
      },
      {
        store: personaStore(),
        now: () => NOW,
        secureCookies: false,
        appRoleStore: appRoles,
        sessionStore: createInMemorySessionStore(),
      },
    ),
  );
  await buildDomainApps();
}, 120_000);

afterAll(async () => {
  for (const d of DOMAINS) await apps[d]?.close();
  vi.useRealTimers();
  process.env = savedEnv;
});

describe("one platform sign-in reaches dopams, forensic, social-media and kavach (P1-08)", () => {
  it("login once -> a token per audience -> GET /api/v1/auth/me 200 for the same sub in every domain -> logout ends token issue", async () => {
    // 1. The only login: platform-api, password + TOTP.
    const login = await gateway.handleAuthRoute(loginRequest({ username: USERNAME, password: PASSWORD, totp: await currentCode(NOW) }));
    expect(login?.status).toBe(200);
    const platformCookie = cookieOf(login);
    expect(platformCookie).toMatch(/^platform_session=/);

    // 2. The same platform session buys a token for each domain audience; no second credential is presented.
    const tokens = {} as Record<Domain, string>;
    const claims = {} as Record<Domain, AccessTokenClaims>;
    for (const audience of DOMAINS) {
      const response = await requestToken(platformCookie, audience);
      expect(response?.status, `token for ${audience}`).toBe(200);
      tokens[audience] = tokenOf(response, audience);
      const verified = await verifyAccessToken(tokens[audience], { audience, jwks, now: NOW });
      expect(verified.ok, `platform token for ${audience} verifies`).toBe(true);
      claims[audience] = (verified as { ok: true; claims: AccessTokenClaims }).claims;
      expect(claims[audience].aud).toBe(audience);
      const header = JSON.parse(Buffer.from(tokens[audience].split(".")[0], "base64url").toString("utf8")) as Record<string, unknown>;
      expect(header, "a platform access token, never a domain-minted credential").toMatchObject({ typ: ACCESS_TOKEN_TYP, alg: "EdDSA" });
      expect(claims[audience].roles).toEqual(ROLES[audience]);
    }
    const subs = new Set(DOMAINS.map((d) => claims[d].sub));
    const sids = new Set(DOMAINS.map((d) => claims[d].sid));
    expect([...subs]).toEqual([USER_ID]);
    expect(sids.size).toBe(1); // every token comes from the one platform session

    // 3. Each domain accepts its own cookie and answers /auth/me for that same subject.
    for (const audience of DOMAINS) {
      const res = await apps[audience].inject({
        method: "GET",
        url: "/api/v1/auth/me",
        headers: { cookie: `pp_at_${audience}=${tokens[audience]}` },
      });
      expect(res.statusCode, `${audience} /auth/me: ${res.body}`).toBe(200);
      const body = res.json() as { user?: Record<string, unknown> } & Record<string, unknown>;
      if (audience === "kavach") {
        // kavach keys its principal by the platform username of the token's subject (auth/session.ts).
        expect(body.username).toBe(claims.kavach.preferred_username);
        expect(body.roles).toEqual(ROLES.kavach);
      } else {
        // D-P1-8 on an empty actor directory: the actor is inserted with user_id = platformSubToActorId(sub) (hotfix
        // 3617062: user_account.user_id is a UUID column; a non-UUID sub maps to a stable v5 UUID).
        expect(body.user).toMatchObject({ userId: ACTOR_ID, username: USERNAME, sid: claims[audience].sid, roles: ROLES[audience] });
        expect(ACTOR_ID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      }
      expect(claims[audience].preferred_username).toBe(USERNAME);
    }
    for (const d of ["dopams", "forensic", "social-media"] as const) {
      expect(stub.seen[d]?.some((sql) => /INSERT INTO user_account/i.test(sql)), `${d} actor upsert`).toBe(true);
      expect(stub.seen[d]?.some((sql) => /password/i.test(sql)), `${d} never touches a credential column`).toBe(false);
    }

    // 4. A token is bound to its own audience: dopams refuses the forensic token, kavach the dopams token.
    const crossed = await apps.dopams.inject({ method: "GET", url: "/api/v1/auth/me", headers: { authorization: `Bearer ${tokens.forensic}` } });
    expect(crossed.statusCode).toBe(401);
    expect((crossed.json() as { error: { code: string } }).error.code).toBe("TOKEN_AUDIENCE");
    const crossedKavach = await apps.kavach.inject({ method: "GET", url: "/api/v1/auth/me", headers: { authorization: `Bearer ${tokens.dopams}` } });
    expect(crossedKavach.statusCode).toBe(401);

    // 5. No domain offers a second login: the local login route is gone (404 even with a valid token).
    for (const audience of DOMAINS) {
      const res = await apps[audience].inject({
        method: "POST",
        url: "/api/v1/auth/login",
        headers: { authorization: `Bearer ${tokens[audience]}`, "content-type": "application/json" },
        payload: { username: USERNAME, password: PASSWORD },
      });
      expect(res.statusCode, `${audience} POST /api/v1/auth/login`).toBe(404);
    }

    // 6. Platform logout revokes the session: the token endpoint refuses every audience afterwards.
    const out = await logout(platformCookie);
    expect(out?.status).toBeLessThan(300);
    for (const audience of DOMAINS) {
      const refused = await requestToken(platformCookie, audience);
      expect(refused?.status, `token for ${audience} after logout`).toBe(401);
      expect(await errorCode(refused)).toBe("AUTH_REQUIRED");
    }
  });
});
