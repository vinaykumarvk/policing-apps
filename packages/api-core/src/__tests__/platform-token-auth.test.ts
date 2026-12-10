// ADR-006 P1-04: createPlatformTokenAuth, the shared domain verifier (D-P1-1, D-P1-2, D-P1-4).
// Keys are generated per run (G-P1-005). Good tokens come from authz mintAccessToken; hostile tokens are built with
// jose directly so they can carry any header/claims.
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import {
  createJwksResolver,
  mintAccessToken,
  type AccessTokenInput,
  type JwksResolver,
  type PlatformSigningKey,
} from "@policing-platform/authz";
import {
  createPlatformTokenAuth,
  registerPlatformAuthMeRoute,
  platformJwksFromEnv,
  DEFAULT_ACTOR_UPSERT_SQL,
  PLATFORM_ACTOR_CACHE_TTL_MS,
  type PlatformTokenAuthConfig,
} from "../auth/platform-token-auth";
import * as core from "../index";

const KID = "test-k1";
const SUB = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";

let sk: PlatformSigningKey;
let otherKey: CryptoKey;
let publicKeysJson: string;
let jwks: JwksResolver;

beforeAll(async () => {
  const pair = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const pub = await exportJWK(pair.publicKey);
  const publicJwk = { kty: "OKP", crv: "Ed25519", x: pub.x, kid: KID, alg: "EdDSA", use: "sig" };
  publicKeysJson = JSON.stringify({ keys: [publicJwk] });
  sk = { key: pair.privateKey as CryptoKey, kid: KID, publicJwk };
  otherKey = (await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true })).privateKey as CryptoKey;
  jwks = createJwksResolver({ publicKeysJson })!;
});

function input(over: Partial<AccessTokenInput> = {}): AccessTokenInput {
  return {
    aud: "dopams",
    sub: SUB,
    preferred_username: "test.officer",
    roles: ["investigating_officer"],
    scope: { tenant: "ap", nodes: ["ap/guntur"] },
    postings: [{ path: "ap/guntur", rank: "SI", rank_level: 5, designation: "Sub-Inspector" }],
    sid: SID,
    auth_time: Math.floor(Date.now() / 1000) - 60,
    ...over,
  };
}

async function mint(over: Partial<AccessTokenInput> = {}, now = new Date()): Promise<string> {
  return (await mintAccessToken(sk, input(over), now)).token;
}

/** Signs arbitrary claims with jose (iat/exp relative to now) so header and payload can be hostile. */
async function forge(
  over: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  key: CryptoKey = sk.key,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { iat = now - 5, exp = now + 295, ...rest } = {
    iss: "platform-api",
    ...input(),
    jti: `j-${Math.random().toString(36).slice(2)}`,
    ...over,
  } as Record<string, unknown> & { iat?: number; exp?: number };
  return new SignJWT(rest).setProtectedHeader({ alg: "EdDSA", kid: KID, typ: "at+jwt", ...header } as never)
    .setIssuedAt(iat as number).setExpirationTime(exp as number).sign(key);
}

interface Harness {
  app: FastifyInstance;
  sql: string[];
  setDbDown: (down: boolean) => void;
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function build(over: Partial<PlatformTokenAuthConfig> = {}, rows: any[] = []): Promise<Harness> {
  const sql: string[] = [];
  let down = false;
  const app = Fastify({ logger: false });
  await app.register(cookie);
  const auth = createPlatformTokenAuth({
    audience: "dopams",
    jwks,
    queryFn: async (text: string) => {
      if (down) throw new Error("db down");
      sql.push(text);
      return { rows, rowCount: 1 };
    },
    publicRoutes: ["/health"],
    ...over,
  });
  auth.register(app);
  app.get("/health", async () => ({ ok: true }));
  app.get("/x", async (req) => ({ user: req.authUser ?? null }));
  registerPlatformAuthMeRoute(app);
  await app.ready();
  apps.push(app);
  return { app, sql, setDbDown: (d) => { down = d; } };
}

const code = (res: { json: () => any }) => res.json()?.error?.code;

describe("createPlatformTokenAuth: creation", () => {
  it("is exported from the api-core index", () => {
    expect(typeof core.createPlatformTokenAuth).toBe("function");
    expect(typeof core.registerPlatformAuthMeRoute).toBe("function");
  });

  it("throws at creation when the JWKS is missing in production", () => {
    const base = { audience: "dopams", queryFn: async () => ({ rows: [], rowCount: 0 }), publicRoutes: [] };
    expect(() => createPlatformTokenAuth({ ...base, jwks: null, nodeEnv: "production" })).toThrow(/JWKS/);
    expect(() => createPlatformTokenAuth({ ...base, jwks: undefined, nodeEnv: "production" })).toThrow(/JWKS/);
    expect(() => createPlatformTokenAuth({ ...base, jwks, nodeEnv: "production" })).not.toThrow();
  });

  it("outside production a missing JWKS is allowed but every token is refused", async () => {
    const { app } = await build({ jwks: null, nodeEnv: "test" });
    const res = await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await mint() } });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe("TOKEN_INVALID");
  });

  it("refuses an unknown audience", () => {
    expect(() =>
      createPlatformTokenAuth({ audience: "puda", jwks, queryFn: async () => ({ rows: [], rowCount: 0 }), publicRoutes: [] }),
    ).toThrow(/audience/);
  });

  it("platformJwksFromEnv reads PLATFORM_TOKEN_PUBLIC_KEYS and returns null when unset", () => {
    expect(typeof platformJwksFromEnv({ PLATFORM_TOKEN_PUBLIC_KEYS: publicKeysJson, NODE_ENV: "test" })).toBe("function");
    expect(platformJwksFromEnv({ NODE_ENV: "test" })).toBeNull();
  });
});

describe("createPlatformTokenAuth: token source", () => {
  it("public routes bypass auth", async () => {
    const { app, sql } = await build();
    const res = await app.inject({ method: "GET", url: "/health?probe=1" });
    expect(res.statusCode).toBe(200);
    expect(sql).toHaveLength(0);
  });

  it("no token -> 401 TOKEN_MISSING with {error:{code}}", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/x" });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: "TOKEN_MISSING", message: expect.any(String) } });
  });

  it("cookie pp_at_<audience> -> 200 with authUser from the token; never sets a cookie", async () => {
    const { app } = await build({}, [{ user_type: "ANALYST", unit_id: "33333333-3333-4333-8333-333333333333" }]);
    const res = await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await mint({ stepup_at: Math.floor(Date.now() / 1000) - 30 }) } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["set-cookie"]).toBeUndefined();
    const u = res.json().user;
    expect(u).toMatchObject({
      userId: SUB,
      username: "test.officer",
      roles: ["investigating_officer"],
      userType: "ANALYST",
      unitId: "33333333-3333-4333-8333-333333333333",
      platformScope: { tenant: "ap", nodes: ["ap/guntur"] },
      postings: [{ path: "ap/guntur", rank: "SI", rank_level: 5, designation: "Sub-Inspector" }],
      sid: SID,
      tenant: "ap",
      scopePaths: ["ap/guntur"],
    });
    expect(typeof u.jti).toBe("string");
    expect(u.jti.length).toBeGreaterThan(0);
    expect(typeof u.stepupAt).toBe("number");
  });

  it("defaults userType/unitId when the actor directory returns no row; stepupAt absent without the claim", async () => {
    const { app } = await build();
    const u = (await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await mint() } })).json().user;
    expect(u.userType).toBe("OFFICER");
    expect(u.unitId).toBeNull();
    expect(u.stepupAt).toBeUndefined();
  });

  it("Bearer at+jwt accepted", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/x", headers: { authorization: `Bearer ${await mint()}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.userId).toBe(SUB);
  });

  it("Bearer wins over the cookie (good bearer + garbage cookie -> 200)", async () => {
    const { app } = await build();
    const res = await app.inject({
      method: "GET", url: "/x", headers: { authorization: `Bearer ${await mint()}` }, cookies: { pp_at_dopams: "garbage" },
    });
    expect(res.statusCode).toBe(200);
  });

  it("Bearer wins over the cookie (garbage bearer + good cookie -> 401)", async () => {
    const { app } = await build();
    const res = await app.inject({
      method: "GET", url: "/x", headers: { authorization: "Bearer not.a.jwt" }, cookies: { pp_at_dopams: await mint() },
    });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe("TOKEN_INVALID");
  });

  it("another audience's cookie is ignored -> TOKEN_MISSING", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/x", cookies: { pp_at_forensic: await mint({ aud: "forensic" }) } });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe("TOKEN_MISSING");
  });

  it("the old app session cookie is ignored -> TOKEN_MISSING", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/x", cookies: { dopams_auth: await mint() } });
    expect(code(res)).toBe("TOKEN_MISSING");
  });
});

describe("createPlatformTokenAuth: refusal codes", () => {
  it("expired -> 401 TOKEN_EXPIRED", async () => {
    const { app } = await build();
    const now = Math.floor(Date.now() / 1000);
    const res = await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await forge({ iat: now - 900, exp: now - 600 }) } });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe("TOKEN_EXPIRED");
  });

  it("token for another audience presented in this audience's cookie -> 401 TOKEN_AUDIENCE", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await mint({ aud: "forensic" }) } });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe("TOKEN_AUDIENCE");
  });

  for (const typ of ["launch+jwt", "dlg+jwt", "JWT"]) {
    it(`typ ${typ} -> 401 TOKEN_TYPE (cookie and bearer)`, async () => {
      const { app } = await build();
      const tok = await forge({}, { typ });
      for (const req of [{ cookies: { pp_at_dopams: tok } }, { headers: { authorization: `Bearer ${tok}` } }]) {
        const res = await app.inject({ method: "GET", url: "/x", ...req });
        expect(res.statusCode).toBe(401);
        expect(code(res)).toBe("TOKEN_TYPE");
      }
    });
  }

  it("old HS256 local session token (dev secret) -> 401 TOKEN_INVALID wherever it is presented", async () => {
    const { app } = await build();
    const hs = await new SignJWT({ userId: "x", userType: "OFFICER", roles: ["admin"], jti: "j" })
      .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("5m").setIssuer("dopams").setAudience("dopams")
      .sign(new TextEncoder().encode("test-only-hs256-secret-generated-for-this-test"));
    for (const req of [
      { cookies: { pp_at_dopams: hs } },
      { headers: { authorization: `Bearer ${hs}` } },
      { cookies: { pp_at_dopams: hs, dopams_auth: hs }, headers: { authorization: `Bearer ${hs}` } },
    ]) {
      const res = await app.inject({ method: "GET", url: "/x", ...req });
      expect(res.statusCode).toBe(401);
      expect(code(res)).toBe("TOKEN_INVALID");
    }
  });

  const invalid: Array<[string, () => Promise<string>]> = [
    ["wrong key", () => forge({}, {}, otherKey)],
    ["unknown kid", () => forge({}, { kid: "nope" })],
    ["wrong iss", () => forge({ iss: "dopams" })],
    ["missing sid", () => forge({ sid: undefined })],
    ["missing roles", () => forge({ roles: undefined })],
    ["missing scope", () => forge({ scope: undefined })],
    ["alg none", async () => {
      const [, p] = (await forge()).split(".");
      return `${Buffer.from(JSON.stringify({ alg: "none", typ: "at+jwt", kid: KID })).toString("base64url")}.${p}.`;
    }],
    ["tampered payload", async () => {
      const [h, p, s] = (await forge()).split(".");
      const body = { ...JSON.parse(Buffer.from(p, "base64url").toString()), roles: ["platform_administrator"] };
      return `${h}.${Buffer.from(JSON.stringify(body)).toString("base64url")}.${s}`;
    }],
    ["garbage", async () => "not.a.jwt"],
  ];
  for (const [name, make] of invalid) {
    it(`${name} -> 401 TOKEN_INVALID`, async () => {
      const { app, sql } = await build();
      const res = await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await make() } });
      expect(res.statusCode).toBe(401);
      expect(code(res)).toBe("TOKEN_INVALID");
      expect(res.headers["set-cookie"]).toBeUndefined();
      expect(sql).toHaveLength(0);
    });
  }

  it("two audiences -> 401 (TOKEN_AUDIENCE)", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await forge({ aud: ["dopams", "forensic"] }) } });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe("TOKEN_AUDIENCE");
  });

  it("a request already authenticated by createDelegationAuth is left alone; a bare dlg+jwt is not", async () => {
    const app = Fastify({ logger: false });
    await app.register(cookie);
    app.addHook("onRequest", async (req) => {
      if (req.headers["x-test-delegation"]) {
        req.authUser = { userId: "d", userType: "OFFICER", roles: ["r"], jti: "j", unitId: null };
        req.signoffPrincipalSource = "delegation";
      }
    });
    createPlatformTokenAuth({ audience: "dopams", jwks, queryFn: async () => ({ rows: [], rowCount: 1 }), publicRoutes: [] }).register(app);
    app.get("/x", async (req) => ({ user: req.authUser }));
    await app.ready();
    apps.push(app);
    expect((await app.inject({ method: "GET", url: "/x", headers: { "x-test-delegation": "1" } })).statusCode).toBe(200);
    const dlg = await forge({}, { typ: "dlg+jwt" });
    expect((await app.inject({ method: "GET", url: "/x", headers: { authorization: `Bearer ${dlg}` } })).statusCode).toBe(401);
  });
});

describe("createPlatformTokenAuth: actor upsert (D-P1-4)", () => {
  it("default upsert targets user_account, ON CONFLICT (user_id), never a password or credential column", () => {
    expect(DEFAULT_ACTOR_UPSERT_SQL).toMatch(/INSERT INTO user_account/);
    expect(DEFAULT_ACTOR_UPSERT_SQL).toMatch(/ON CONFLICT \(user_id\) DO UPDATE/);
    expect(DEFAULT_ACTOR_UPSERT_SQL).not.toMatch(/password|mfa_|secret|token/i);
  });

  it("upserts once per user per 5-minute window, then again after it expires", async () => {
    let nowMs = Date.now();
    const { app, sql } = await build({ now: () => new Date(nowMs) });
    const tok = await mint({}, new Date(nowMs));
    for (let i = 0; i < 3; i++) {
      expect((await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: tok } })).statusCode).toBe(200);
    }
    expect(sql.filter((s) => /user_account/.test(s))).toHaveLength(1);

    // A second user gets its own upsert.
    const other = await mint({ sub: "44444444-4444-4444-8444-444444444444", preferred_username: "other.user" }, new Date(nowMs));
    await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: other } });
    expect(sql).toHaveLength(2);

    nowMs += PLATFORM_ACTOR_CACHE_TTL_MS + 1000;
    const fresh = await mint({}, new Date(nowMs));
    expect((await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: fresh } })).statusCode).toBe(200);
    expect(sql).toHaveLength(3);
  });

  it("a changed username re-upserts within the window", async () => {
    const { app, sql } = await build();
    await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await mint() } });
    await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await mint({ preferred_username: "renamed.officer" }) } });
    expect(sql).toHaveLength(2);
  });

  it("concurrent first requests share one upsert", async () => {
    const { app, sql } = await build();
    const tok = await mint();
    const res = await Promise.all([1, 2, 3, 4].map(() => app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: tok } })));
    expect(res.every((r) => r.statusCode === 200)).toBe(true);
    expect(sql).toHaveLength(1);
  });

  it("upsert failure -> 503 AUTH_STATE_UNAVAILABLE (fail closed) and nothing is cached", async () => {
    const h = await build();
    h.setDbDown(true);
    const tok = await mint();
    const res = await h.app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: tok } });
    expect(res.statusCode).toBe(503);
    expect(code(res)).toBe("AUTH_STATE_UNAVAILABLE");
    expect(res.headers["retry-after"]).toBeDefined();
    h.setDbDown(false);
    expect((await h.app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: tok } })).statusCode).toBe(200);
    expect(h.sql).toHaveLength(1);
  });

  it("a custom upsertActor replaces the default and its record fills userType/unitId", async () => {
    const seen: unknown[] = [];
    const { app, sql } = await build({
      upsertActor: async (actor) => { seen.push(actor); return { userType: "SUPERVISOR", unitId: null }; },
    });
    const u = (await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await mint() } })).json().user;
    expect(seen).toEqual([{ userId: SUB, username: "test.officer" }]);
    expect(sql).toHaveLength(0);
    expect(u.userType).toBe("SUPERVISOR");
  });

  it("a throwing custom upsertActor -> 503", async () => {
    const { app } = await build({ upsertActor: async () => { throw new Error("boom"); } });
    const res = await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await mint() } });
    expect(res.statusCode).toBe(503);
    expect(code(res)).toBe("AUTH_STATE_UNAVAILABLE");
  });
});

describe("usernameMappedUpsertActor (D-P1-8)", () => {
  type Row = { user_id: string; username: string; user_type: string | null; unit_id: string | null };
  const LOCAL_ID = "33333333-3333-4333-8333-333333333333";

  /** In-memory user_account with both unique keys; `beforeInsert` simulates a concurrent writer. */
  function fakeDirectory(rows: Row[], beforeInsert?: () => void) {
    const sql: string[] = [];
    const queryFn = async (text: string, params: unknown[] = []) => {
      sql.push(text);
      if (text === core.ACTOR_BY_USERNAME_SQL) {
        return { rows: rows.filter((r) => r.username === params[0]), rowCount: 0 };
      }
      if (text === core.ACTOR_INSERT_SQL) {
        beforeInsert?.();
        const [userId, username] = params as string[];
        if (rows.some((r) => r.user_id === userId || r.username === username)) return { rows: [], rowCount: 0 };
        const row = { user_id: userId, username, user_type: null, unit_id: null };
        rows.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (text === core.ACTOR_RENAME_SQL) {
        const [userId, username] = params as string[];
        const row = rows.find((r) => r.user_id === userId);
        if (!row || rows.some((r) => r.username === username)) return { rows: [], rowCount: 0 };
        row.username = username;
        return { rows: [row], rowCount: 1 };
      }
      throw new Error(`unexpected SQL ${text}`);
    };
    return { queryFn, sql, rows };
  }

  it("an existing username resolves to that row's user_id (not the token sub) and inserts nothing", async () => {
    const d = fakeDirectory([{ user_id: LOCAL_ID, username: "test.officer", user_type: "SUPERVISOR", unit_id: "u1" }]);
    const rec = await core.usernameMappedUpsertActor({ userId: SUB, username: "test.officer" }, d.queryFn);
    expect(rec).toEqual({ userId: LOCAL_ID, userType: "SUPERVISOR", unitId: "u1" });
    expect(d.sql).toEqual([core.ACTOR_BY_USERNAME_SQL]);
    expect(d.rows).toHaveLength(1);
  });

  it("an unknown username inserts a new actor with user_id = sub and no credential column", async () => {
    const d = fakeDirectory([]);
    const rec = await core.usernameMappedUpsertActor({ userId: SUB, username: "new.officer" }, d.queryFn);
    expect(rec).toMatchObject({ userId: SUB });
    expect(d.rows).toEqual([{ user_id: SUB, username: "new.officer", user_type: null, unit_id: null }]);
    expect(core.ACTOR_INSERT_SQL).not.toMatch(/password|mfa|failed_login|locked/i);
    expect(core.ACTOR_INSERT_SQL).toMatch(/ON CONFLICT DO NOTHING/);
  });

  it("a concurrent insert of the same username resolves to the winner's row instead of failing", async () => {
    const rows: Row[] = [];
    const d = fakeDirectory(rows, () => rows.push({ user_id: LOCAL_ID, username: "race.officer", user_type: null, unit_id: null }));
    const rec = await core.usernameMappedUpsertActor({ userId: SUB, username: "race.officer" }, d.queryFn);
    expect(rec).toMatchObject({ userId: LOCAL_ID });
    expect(rows).toHaveLength(1);
  });

  it("a sub that owns a row under an older username is renamed in place", async () => {
    const d = fakeDirectory([{ user_id: SUB, username: "old.name", user_type: null, unit_id: null }]);
    const rec = await core.usernameMappedUpsertActor({ userId: SUB, username: "new.name" }, d.queryFn);
    expect(rec).toMatchObject({ userId: SUB });
    expect(d.rows).toEqual([{ user_id: SUB, username: "new.name", user_type: null, unit_id: null }]);
  });

  it("a unique violation during the rename is absorbed and the username's owner is returned", async () => {
    const rows: Row[] = [{ user_id: SUB, username: "old.name", user_type: null, unit_id: null }];
    const base = fakeDirectory(rows);
    const queryFn = async (text: string, params: unknown[] = []) => {
      if (text === core.ACTOR_RENAME_SQL) {
        rows.push({ user_id: LOCAL_ID, username: "taken.name", user_type: null, unit_id: null });
        throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
      }
      return base.queryFn(text, params);
    };
    const rec = await core.usernameMappedUpsertActor({ userId: SUB, username: "taken.name" }, queryFn);
    expect(rec).toMatchObject({ userId: LOCAL_ID });
  });

  it("a platform sub of the form user-<uuid> inserts its UUID (user_account.user_id is a UUID column)", async () => {
    const d = fakeDirectory([]);
    const uuid = "22222222-2222-4222-8222-222222222222";
    const rec = await core.usernameMappedUpsertActor({ userId: `user-${uuid}`, username: "fresh.officer" }, d.queryFn);
    expect(rec).toMatchObject({ userId: uuid });
    expect(d.rows).toEqual([{ user_id: uuid, username: "fresh.officer", user_type: null, unit_id: null }]);
  });

  it("platformSubToActorId: UUID kept, user-<uuid> stripped, anything else a stable v5 UUID", () => {
    const re = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(core.platformSubToActorId(SUB)).toBe(SUB);
    expect(core.platformSubToActorId("user-ABCDEF01-2345-4678-9abc-def012345678")).toBe("abcdef01-2345-4678-9abc-def012345678");
    const a = core.platformSubToActorId("legacy-admin");
    expect(a).toMatch(re);
    expect(core.platformSubToActorId("legacy-admin")).toBe(a);
    expect(core.platformSubToActorId("legacy-admin2")).not.toBe(a);
    expect(core.platformSubToActorId("user-not-a-uuid")).toMatch(re);
  });

  it("request.authUser.userId is the mapped local actor; username and roles still come from the token", async () => {
    const d = fakeDirectory([{ user_id: LOCAL_ID, username: "test.officer", user_type: "OFFICER", unit_id: null }]);
    const { app } = await build({ queryFn: d.queryFn as never, upsertActor: core.usernameMappedUpsertActor });
    const u = (await app.inject({ method: "GET", url: "/x", cookies: { pp_at_dopams: await mint() } })).json().user;
    expect(u).toMatchObject({ userId: LOCAL_ID, username: "test.officer", roles: ["investigating_officer"] });
  });
});

describe("registerPlatformAuthMeRoute", () => {
  it("GET /api/v1/auth/me returns the token identity without a credential lookup", async () => {
    const { app, sql } = await build();
    const res = await app.inject({ method: "GET", url: "/api/v1/auth/me", cookies: { pp_at_dopams: await mint() } });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ userId: SUB, username: "test.officer", roles: ["investigating_officer"], sid: SID });
    expect(sql.every((s) => s === DEFAULT_ACTOR_UPSERT_SQL)).toBe(true);
  });

  it("GET /api/v1/auth/me without a token -> 401 TOKEN_MISSING", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/api/v1/auth/me" });
    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe("TOKEN_MISSING");
  });
});
