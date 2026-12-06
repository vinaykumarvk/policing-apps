/**
 * AP KAVACH PPB-003 (amendment AM-PPB003): createAuthMiddleware({ cookieOnly: true }) reads the session JWT only from
 * the session cookie. A request carrying `Authorization: Bearer` that createDelegationAuth did not already authenticate
 * is refused with 401 SESSION_COOKIE_REQUIRED (never a fallback to the header). The platform delegation token on
 * /api/v1/ai-outputs* (createDelegationAuth runs first) keeps working. Without the flag the previous cookie-or-bearer
 * behaviour is unchanged (PUDA apps/api, kavach-api, platform-api).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import { createDelegationAuth, createJwksResolver, mintDelegationToken, type PostingClaim } from "@policing-platform/authz";
import { generateTestKeyPair, publicKeysJson, type TestKeyPair } from "../../../authz/src/__tests__/helpers";
import { createAuthMiddleware } from "../middleware/auth-middleware";
import type { QueryFn } from "../types";

const COOKIE = "dopams_auth";
const APP_ID = "dopams";
const SECRET = "ppb003-unit-test-secret-0123456789";
const LOCAL_USER_ID = "00000000-0000-4000-8000-000000000003";

/** No deny-list rows, no activity rows: nothing revoked, nothing inactive. */
const queryFn: QueryFn = (async () => ({ rows: [], rowCount: 0 })) as unknown as QueryFn;

const POSTING: PostingClaim = { path: "ap.rng_guntur.dst_2814", rank: "SP", rank_level: 4, designation: "Superintendent of Police" };

async function build(opts: { cookieOnly?: boolean; pair: TestKeyPair }): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  // Same order as dopams/forensic/social-media app.ts: delegation hook first, then the session middleware.
  const delegation = createDelegationAuth(APP_ID, {
    jwks: createJwksResolver({ publicKeysJson: publicKeysJson(opts.pair) }),
    routePrefix: "/api/v1/ai-outputs",
    findLocalUser: async (username) => (username === "sp.guntur" ? { userId: LOCAL_USER_ID, userType: "OFFICER", unitId: null } : null),
  });
  app.addHook("onRequest", delegation as unknown as (req: FastifyRequest, reply: FastifyReply) => Promise<void>);
  const auth = createAuthMiddleware({
    cookieName: COOKIE,
    defaultDevSecret: SECRET,
    queryFn,
    appId: APP_ID,
    ...(opts.cookieOnly !== undefined ? { cookieOnly: opts.cookieOnly } : {}),
  });
  auth.register(app);
  const who = async (req: FastifyRequest) => ({
    userId: req.authUser?.userId ?? null,
    userType: req.authUser?.userType ?? null,
    source: req.signoffPrincipalSource ?? "session",
  });
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/api/v1/alerts", who);
  app.get("/api/v1/ai-outputs", who);
  app.post("/api/v1/auth/mfa/verify", who);
  await app.ready();
  (app as unknown as { mint: typeof auth.generateToken }).mint = auth.generateToken;
  return app;
}

const mint = (app: FastifyInstance, userType = "OFFICER") =>
  (app as unknown as { mint: (u: { user_id: string; user_type: string; roles: string[]; unit_id: null }) => string }).mint({
    user_id: "11111111-1111-4111-8111-111111111111",
    user_type: userType,
    roles: ["ADMINISTRATOR"],
    unit_id: null,
  });

const body = (res: { body: string }) => JSON.parse(res.body) as Record<string, unknown>;

describe("createAuthMiddleware cookieOnly: true (PPB-003, AM-PPB003)", () => {
  let pair: TestKeyPair;
  let app: FastifyInstance;
  let session: string;
  let delegation: string;

  beforeAll(async () => {
    pair = await generateTestKeyPair();
    app = await build({ cookieOnly: true, pair });
    session = mint(app);
    delegation = (await mintDelegationToken({ username: "sp.guntur", postings: [POSTING], roles: ["sp"] }, APP_ID, pair.privateKey, pair.kid, new Date(), 300)).token;
  });
  afterAll(async () => {
    await app.close();
  });

  it("a valid session JWT sent as Authorization: Bearer → 401 SESSION_COOKIE_REQUIRED", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/alerts", headers: { authorization: `Bearer ${session}` } });
    expect(res.statusCode).toBe(401);
    expect(body(res)).toMatchObject({ error: "SESSION_COOKIE_REQUIRED", statusCode: 401 });
  });

  it("the scheme is matched case-insensitively (bearer / BEARER) → 401 SESSION_COOKIE_REQUIRED", async () => {
    for (const scheme of ["bearer", "BEARER"]) {
      const res = await app.inject({ method: "GET", url: "/api/v1/alerts", headers: { authorization: `${scheme} ${session}` } });
      expect(res.statusCode, scheme).toBe(401);
      expect(body(res).error, scheme).toBe("SESSION_COOKIE_REQUIRED");
    }
  });

  it("a Bearer header next to a valid session cookie is still refused (no silent preference, no fallback)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/alerts",
      cookies: { [COOKIE]: session },
      headers: { authorization: `Bearer ${session}` },
    });
    expect(res.statusCode).toBe(401);
    expect(body(res).error).toBe("SESSION_COOKIE_REQUIRED");
  });

  it("the same session JWT in the session cookie → 200, authenticated as the session user", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/alerts", cookies: { [COOKIE]: session } });
    expect(res.statusCode).toBe(200);
    expect(body(res)).toEqual({ userId: "11111111-1111-4111-8111-111111111111", userType: "OFFICER", source: "session" });
  });

  it("no credential → 401 AUTHENTICATION_REQUIRED; an invalid cookie → 401 INVALID_TOKEN (unchanged codes)", async () => {
    const none = await app.inject({ method: "GET", url: "/api/v1/alerts" });
    expect(none.statusCode).toBe(401);
    expect(body(none).error).toBe("AUTHENTICATION_REQUIRED");
    const bad = await app.inject({ method: "GET", url: "/api/v1/alerts", cookies: { [COOKIE]: "not.a.jwt" } });
    expect(bad.statusCode).toBe(401);
    expect(body(bad).error).toBe("INVALID_TOKEN");
  });

  it("a non-Bearer Authorization header (e.g. Basic) is ignored: the cookie decides", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/alerts", headers: { authorization: "Basic dXNlcjpwYXNz" } });
    expect(res.statusCode).toBe(401);
    expect(body(res).error).toBe("AUTHENTICATION_REQUIRED");
  });

  it("public routes are untouched by a Bearer header", async () => {
    const res = await app.inject({ method: "GET", url: "/health", headers: { authorization: `Bearer ${session}` } });
    expect(res.statusCode).toBe(200);
  });

  it("delegation path intact: a platform delegation token on /api/v1/ai-outputs → 200 as the mapped local user (source delegation)", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/ai-outputs", headers: { authorization: `Bearer ${delegation}` } });
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res)).toEqual({ userId: LOCAL_USER_ID, userType: "OFFICER", source: "delegation" });
  });

  it("delegation path intact: a delegation token outside /api/v1/ai-outputs* → 403 DELEGATION_TOKEN_AUDIENCE (delegation hook)", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/alerts", headers: { authorization: `Bearer ${delegation}` } });
    expect(res.statusCode).toBe(403);
    expect(body(res).error).toBe("DELEGATION_TOKEN_AUDIENCE");
  });

  it("a session JWT (not a delegation token) as Bearer on /api/v1/ai-outputs → 401 SESSION_COOKIE_REQUIRED", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/ai-outputs", headers: { authorization: `Bearer ${session}` } });
    expect(res.statusCode).toBe(401);
    expect(body(res).error).toBe("SESSION_COOKIE_REQUIRED");
  });

  it("MFA_CHALLENGE: refused as Bearer even on /api/v1/auth/mfa/*; as the cookie it reaches only /api/v1/auth/mfa/*", async () => {
    const challenge = mint(app, "MFA_CHALLENGE");
    const viaBearer = await app.inject({ method: "POST", url: "/api/v1/auth/mfa/verify", headers: { authorization: `Bearer ${challenge}` } });
    expect(viaBearer.statusCode).toBe(401);
    expect(body(viaBearer).error).toBe("SESSION_COOKIE_REQUIRED");
    const viaCookie = await app.inject({ method: "POST", url: "/api/v1/auth/mfa/verify", cookies: { [COOKIE]: challenge } });
    expect(viaCookie.statusCode).toBe(200);
    expect(body(viaCookie).userType).toBe("MFA_CHALLENGE");
    const elsewhere = await app.inject({ method: "GET", url: "/api/v1/alerts", cookies: { [COOKIE]: challenge } });
    expect(elsewhere.statusCode).toBe(403);
    expect(body(elsewhere).error).toBe("MFA_REQUIRED");
  });
});

describe("createAuthMiddleware default (cookieOnly unset / false): previous behaviour unchanged", () => {
  let pair: TestKeyPair;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    pair = await generateTestKeyPair();
    apps.push(await build({ pair }), await build({ cookieOnly: false, pair }));
  });
  afterAll(async () => {
    for (const a of apps) await a.close();
  });

  it("a session JWT as Authorization: Bearer → 200", async () => {
    for (const app of apps) {
      const res = await app.inject({ method: "GET", url: "/api/v1/alerts", headers: { authorization: `Bearer ${mint(app)}` } });
      expect(res.statusCode).toBe(200);
      expect(body(res).source).toBe("session");
    }
  });

  it("a session JWT as the cookie → 200; with both, the cookie wins (an invalid header is ignored)", async () => {
    for (const app of apps) {
      const res = await app.inject({ method: "GET", url: "/api/v1/alerts", cookies: { [COOKIE]: mint(app) } });
      expect(res.statusCode).toBe(200);
      const both = await app.inject({
        method: "GET",
        url: "/api/v1/alerts",
        cookies: { [COOKIE]: mint(app) },
        headers: { authorization: "Bearer not.a.jwt" },
      });
      expect(both.statusCode).toBe(200);
    }
  });

  it("no credential → 401 AUTHENTICATION_REQUIRED; invalid Bearer → 401 INVALID_TOKEN", async () => {
    for (const app of apps) {
      expect(body(await app.inject({ method: "GET", url: "/api/v1/alerts" })).error).toBe("AUTHENTICATION_REQUIRED");
      const bad = await app.inject({ method: "GET", url: "/api/v1/alerts", headers: { authorization: "Bearer not.a.jwt" } });
      expect(bad.statusCode).toBe(401);
      expect(body(bad).error).toBe("INVALID_TOKEN");
    }
  });

  it("delegation token on /api/v1/ai-outputs → 200 (source delegation)", async () => {
    const token = (await mintDelegationToken({ username: "sp.guntur", postings: [POSTING], roles: ["sp"] }, APP_ID, pair.privateKey, pair.kid, new Date(), 300)).token;
    for (const app of apps) {
      const res = await app.inject({ method: "GET", url: "/api/v1/ai-outputs", headers: { authorization: `Bearer ${token}` } });
      expect(res.statusCode, res.body).toBe(200);
      expect(body(res).source).toBe("delegation");
    }
  });
});
