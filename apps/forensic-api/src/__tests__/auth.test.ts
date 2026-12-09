// ADR-006 P1-05: forensic accepts only platform access tokens (at+jwt, aud "forensic"); step-up is the platform
// stepup_at claim (D-P1-5). Tokens are minted with a test key generated at run time; its public half reaches the app
// through PLATFORM_TOKEN_PUBLIC_KEYS (src/test-setup.ts).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { refusedTestTokens } from "@puda/api-core";
import { query } from "../db";
import { buildTestApp, getAuthToken, authInject, tokenFor, mintToken, AUTH_COOKIE, NON_EXISTENT_UUID, TestApp } from "../test-helpers";
import { DB_READY } from "../test-db-ready";

let app: TestApp;
let refused: Awaited<ReturnType<typeof refusedTestTokens>>;

beforeAll(async () => {
  app = await buildTestApp();
  refused = await refusedTestTokens(
    { audience: "forensic", sub: "11111111-1111-4111-8111-111111111111", username: "admin", roles: ["ADMINISTRATOR"] },
    "forensic-dev-secret-DO-NOT-USE-IN-PRODUCTION", // the retired local dev secret: its tokens must be refused
  );
});

afterAll(async () => {
  await app.close();
});

const get = (url: string, cookies?: Record<string, string>, headers?: Record<string, string>) =>
  app.inject({ method: "GET", url, ...(cookies ? { cookies } : {}), ...(headers ? { headers } : {}) });
const errorCode = (res: { body: string }) => JSON.parse(res.body).error?.code;
const nowS = () => Math.floor(Date.now() / 1000);

describe("platform access token accepted", () => {
  it.skipIf(!DB_READY)("GET /api/v1/auth/me returns the token identity (cookie pp_at_forensic)", async () => {
    const token = await getAuthToken(app, "examiner1");
    const res = await authInject(app, token, "GET", "/api/v1/auth/me");
    expect(res.statusCode, res.body).toBe(200);
    const { user } = JSON.parse(res.body);
    const row = (await query("SELECT user_id FROM user_account WHERE username = 'examiner1'")).rows[0];
    expect(user.userId).toBe(row.user_id);
    expect(user.username).toBe("examiner1");
    expect(user.sid).toBeTruthy();
  });

  it.skipIf(!DB_READY)("a protected route answers 200 with a valid token", async () => {
    const res = await authInject(app, (await getAuthToken(app, "examiner1"))!, "GET", "/api/v1/cases");
    expect(res.statusCode, res.body).toBe(200);
  });

  it.skipIf(!DB_READY)("Authorization: Bearer is accepted for non-browser clients", async () => {
    const token = await getAuthToken(app, "examiner1");
    const res = await get("/api/v1/auth/me", undefined, { authorization: `Bearer ${token}` });
    expect(res.statusCode, res.body).toBe(200);
  });
});

describe("actor identity by username (D-P1-8)", () => {
  it.skipIf(!DB_READY)("a platform sub that differs from the local user_id resolves to the existing actor", async () => {
    const admin = (await query("SELECT user_id FROM user_account WHERE username = 'admin'")).rows[0];
    const platformSub = crypto.randomUUID();
    const token = await mintToken({ sub: platformSub, username: "admin", roles: ["ADMINISTRATOR"] });
    const res = await authInject(app, token, { method: "GET", url: "/api/v1/auth/me" });
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body).user.userId).toBe(admin.user_id);
    const dup = await query("SELECT count(*)::int AS n FROM user_account WHERE user_id = $1", [platformSub]);
    expect(dup.rows[0].n).toBe(0);
  });

  it.skipIf(!DB_READY)("an unknown username becomes a new actor with user_id = sub and no local credential", async () => {
    const sub = crypto.randomUUID();
    const username = `p105-${sub.slice(0, 8)}`;
    const token = await mintToken({ sub, username, roles: ["FORENSIC_ANALYST"] });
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
    const res = await get("/api/v1/cases");
    expect(res.statusCode).toBe(401);
    expect(errorCode(res)).toBe("TOKEN_MISSING");
  });

  it("another audience's cookie is never read -> 401 TOKEN_MISSING", async () => {
    const res = await get("/api/v1/cases", { pp_at_dopams: refused.otherAudience });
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
    const res = await get("/api/v1/cases", { [AUTH_COOKIE]: refused[kind] });
    expect(res.statusCode).toBe(401);
    expect(errorCode(res)).toBe(expected);
  });

  it("an HS256 session token signed with the old dev secret -> 401", async () => {
    for (const res of [
      await get("/api/v1/cases", { [AUTH_COOKIE]: refused.legacySession }),
      await get("/api/v1/cases", { forensic_auth: refused.legacySession }),
      await get("/api/v1/cases", undefined, { authorization: `Bearer ${refused.legacySession}` }),
    ]) {
      expect(res.statusCode).toBe(401);
    }
  });
});

describe("step-up is the platform stepup_at claim (D-P1-5)", () => {
  it.skipIf(!DB_READY)("DELETE evidence without stepup_at -> 403 STEP_UP_REQUIRED", async () => {
    const token = await tokenFor("admin");
    const res = await authInject(app, token, "DELETE", `/api/v1/evidence/${NON_EXISTENT_UUID}`);
    expect(res.statusCode, res.body).toBe(403);
    expect(errorCode(res)).toBe("STEP_UP_REQUIRED");
  });

  it.skipIf(!DB_READY)("DELETE evidence with a stale stepup_at (16 minutes) -> 403 STEP_UP_REQUIRED", async () => {
    // auth_time must not be later than stepup_at; the token itself is fresh.
    const stale = nowS() - 16 * 60;
    const token = await tokenFor("admin", { stepupAt: stale, authTime: stale - 60 });
    const res = await authInject(app, token, "DELETE", `/api/v1/evidence/${NON_EXISTENT_UUID}`);
    expect(res.statusCode, res.body).toBe(403);
    expect(errorCode(res)).toBe("STEP_UP_REQUIRED");
  });

  it.skipIf(!DB_READY)("DELETE evidence with a fresh stepup_at passes the auth layer", async () => {
    const fresh = nowS() - 60;
    const token = await tokenFor("admin", { stepupAt: fresh, authTime: fresh - 60 });
    const res = await authInject(app, token, "DELETE", `/api/v1/evidence/${NON_EXISTENT_UUID}`);
    expect(res.statusCode, res.body).not.toBe(401);
    expect(errorCode(res)).not.toBe("STEP_UP_REQUIRED");
  });

  it.skipIf(!DB_READY)("admin mutations need the step-up too; reads do not", async () => {
    const plain = await tokenFor("admin");
    const post = await authInject(app, plain, "POST", "/api/v1/admin/users", { username: "x" });
    expect(post.statusCode, post.body).toBe(403);
    expect(errorCode(post)).toBe("STEP_UP_REQUIRED");
    const read = await authInject(app, plain, "GET", "/api/v1/cases");
    expect(read.statusCode).toBe(200);
  });
});

describe("local credential routes are removed", () => {
  it.skipIf(!DB_READY)("POST /api/v1/auth/login and /api/v1/auth/platform-sso answer 404", async () => {
    const token = await getAuthToken(app, "examiner1");
    for (const url of ["/api/v1/auth/login", "/api/v1/auth/platform-sso"]) {
      const res = await authInject(app, token, "POST", url, { username: "examiner1", password: "password" });
      expect(res.statusCode, url).toBe(404);
    }
  });

  it.skipIf(!DB_READY)("ldap, logout, oidc, mfa, saml and auth/config routes answer 404", async () => {
    const token = await getAuthToken(app, "examiner1");
    const routes: Array<["GET" | "POST", string]> = [
      ["POST", "/api/v1/auth/ldap/login"], ["POST", "/api/v1/auth/logout"], ["GET", "/api/v1/auth/oidc/login"],
      ["GET", "/api/v1/auth/oidc/callback"], ["POST", "/api/v1/auth/mfa/verify"], ["POST", "/api/v1/auth/mfa/setup"],
      ["GET", "/api/v1/auth/config"], ["POST", "/api/v1/auth/saml/callback"], ["GET", "/.well-known/saml-metadata.xml"],
    ];
    for (const [method, url] of routes) {
      const res = await authInject(app, token, method, url, method === "POST" ? {} : undefined);
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });
});
