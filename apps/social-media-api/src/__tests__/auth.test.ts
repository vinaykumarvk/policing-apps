// ADR-006 P1-05: social-media accepts only platform access tokens (at+jwt, aud "social-media"). Tokens are minted with
// a test key generated at run time; its public half reaches the app through PLATFORM_TOKEN_PUBLIC_KEYS (src/test-setup.ts).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { refusedTestTokens } from "@puda/api-core";
import { query } from "../db";
import { buildTestApp, getAuthToken, authInject, mintToken, AUTH_COOKIE, SEED_USERS, TestApp } from "../test-helpers";
import { DB_READY } from "../test-db-ready";

let app: TestApp;
let refused: Awaited<ReturnType<typeof refusedTestTokens>>;

beforeAll(async () => {
  app = await buildTestApp();
  refused = await refusedTestTokens(
    { audience: "social-media", sub: "11111111-1111-4111-8111-111111111111", username: "admin", roles: ["ADMINISTRATOR"] },
    "sm-dev-secret-DO-NOT-USE-IN-PRODUCTION", // the retired local dev secret: its tokens must be refused
  );
});

afterAll(async () => {
  await app.close();
});

const get = (url: string, cookies?: Record<string, string>, headers?: Record<string, string>) =>
  app.inject({ method: "GET", url, ...(cookies ? { cookies } : {}), ...(headers ? { headers } : {}) });
const errorCode = (res: { body: string }) => JSON.parse(res.body).error?.code;

describe("platform access token accepted", () => {
  it.skipIf(!DB_READY)("GET /api/v1/auth/me returns the token identity (cookie pp_at_social-media)", async () => {
    const token = (await getAuthToken(app, SEED_USERS.admin.username))!;
    const res = await authInject(app, token, "GET", "/api/v1/auth/me");
    expect(res.statusCode, res.body).toBe(200);
    const { user } = JSON.parse(res.body);
    const row = (await query("SELECT user_id FROM user_account WHERE username = $1", [SEED_USERS.admin.username])).rows[0];
    expect(user.userId).toBe(row.user_id);
    expect(user.username).toBe(SEED_USERS.admin.username);
    expect(Array.isArray(user.roles)).toBe(true);
    expect(user.sid).toBeTruthy();
  });

  it.skipIf(!DB_READY)("a protected route answers 200 with a valid token", async () => {
    const token = (await getAuthToken(app, SEED_USERS.analyst.username))!;
    const res = await authInject(app, token, "GET", "/api/v1/alerts");
    expect(res.statusCode, res.body).toBe(200);
  });

  it.skipIf(!DB_READY)("Authorization: Bearer is accepted for non-browser clients", async () => {
    const token = (await getAuthToken(app, SEED_USERS.admin.username))!;
    const res = await get("/api/v1/auth/me", undefined, { authorization: `Bearer ${token}` });
    expect(res.statusCode, res.body).toBe(200);
  });
});

describe("actor identity by username (D-P1-8)", () => {
  it.skipIf(!DB_READY)("a platform sub that differs from the local user_id resolves to the existing actor", async () => {
    const admin = (await query("SELECT user_id FROM user_account WHERE username = 'admin'")).rows[0];
    const platformSub = crypto.randomUUID();
    const token = await mintToken({ sub: platformSub, username: "admin", roles: ["PLATFORM_ADMINISTRATOR"] });
    const res = await authInject(app, token, { method: "GET", url: "/api/v1/auth/me" });
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body).user.userId).toBe(admin.user_id);
    const dup = await query("SELECT count(*)::int AS n FROM user_account WHERE user_id = $1", [platformSub]);
    expect(dup.rows[0].n).toBe(0);
  });

  it.skipIf(!DB_READY)("an unknown username becomes a new actor with user_id = sub and no local credential", async () => {
    const sub = crypto.randomUUID();
    const username = `p105-${sub.slice(0, 8)}`;
    const token = await mintToken({ sub, username, roles: ["INTELLIGENCE_ANALYST"] });
    const res = await authInject(app, token, { method: "GET", url: "/api/v1/auth/me" });
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body).user.userId).toBe(sub);
    const row = (await query("SELECT user_id FROM user_account WHERE username = $1", [username])).rows[0];
    expect(row).toEqual({ user_id: sub });
    // No local credential can exist at all: P1-09 (D-P1-6) dropped the column.
    const cred = await query(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'user_account' AND column_name = 'password_hash'",
    );
    expect(cred.rows[0].n).toBe(0);
  });
});

describe("refusals", () => {
  it("no token -> 401 TOKEN_MISSING", async () => {
    const res = await get("/api/v1/auth/me");
    expect(res.statusCode).toBe(401);
    expect(errorCode(res)).toBe("TOKEN_MISSING");
  });

  it("another audience's cookie is never read -> 401 TOKEN_MISSING", async () => {
    const res = await get("/api/v1/auth/me", { pp_at_forensic: refused.otherAudience });
    expect(res.statusCode).toBe(401);
    expect(errorCode(res)).toBe("TOKEN_MISSING");
  });

  it.each([
    ["expired", "TOKEN_EXPIRED"],
    ["otherAudience", "TOKEN_AUDIENCE"],
    ["unknownKey", "TOKEN_INVALID"],
    ["launch", "TOKEN_TYPE"],
    ["delegation", "TOKEN_TYPE"],
  ] as const)("%s token -> 401 %s", async (kind, expected) => {
    const res = await get("/api/v1/auth/me", { [AUTH_COOKIE]: refused[kind] });
    expect(res.statusCode).toBe(401);
    expect(errorCode(res)).toBe(expected);
  });

  it("an HS256 session token signed with the old dev secret -> 401", async () => {
    for (const res of [
      await get("/api/v1/auth/me", { [AUTH_COOKIE]: refused.legacySession }),
      await get("/api/v1/auth/me", { sm_auth: refused.legacySession }),
      await get("/api/v1/auth/me", undefined, { authorization: `Bearer ${refused.legacySession}` }),
    ]) {
      expect(res.statusCode).toBe(401);
    }
  });
});

describe("local credential routes are removed", () => {
  it.skipIf(!DB_READY)("POST /api/v1/auth/login and /api/v1/auth/platform-sso answer 404", async () => {
    const token = (await getAuthToken(app, SEED_USERS.admin.username))!;
    for (const url of ["/api/v1/auth/login", "/api/v1/auth/platform-sso"]) {
      const res = await authInject(app, token, "POST", url, { username: "admin", password: "password" });
      expect(res.statusCode, url).toBe(404);
    }
  });

  it.skipIf(!DB_READY)("ldap, logout, oidc, mfa and auth/config routes answer 404", async () => {
    const token = (await getAuthToken(app, SEED_USERS.admin.username))!;
    const routes: Array<["GET" | "POST", string]> = [
      ["POST", "/api/v1/auth/ldap/login"], ["POST", "/api/v1/auth/logout"], ["GET", "/api/v1/auth/oidc/login"],
      ["GET", "/api/v1/auth/oidc/callback"], ["POST", "/api/v1/auth/mfa/verify"], ["POST", "/api/v1/auth/mfa/setup"],
      ["GET", "/api/v1/auth/config"],
    ];
    for (const [method, url] of routes) {
      const res = await authInject(app, token, method, url, method === "POST" ? {} : undefined);
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });
});
