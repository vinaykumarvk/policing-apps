// ADR-006 P3-02 (D-P3-2): registerPlatformAuth, the one-call domain auth wiring (replaces apps/*-api middleware/auth.ts),
// together with registerStepUpEnforcement on real platform tokens. Keys are generated per run (G-P1-005).
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { exportJWK, generateKeyPair } from "jose";
import {
  createJwksResolver,
  mintAccessToken,
  type AccessTokenInput,
  type JwksResolver,
  type PlatformSigningKey,
} from "@policing-platform/authz";
import { registerPlatformAuth, PLATFORM_PUBLIC_ROUTES, ACTOR_BY_USERNAME_SQL } from "../auth/platform-token-auth";
import { registerStepUpEnforcement, currentStepUp } from "../auth/step-up";
import type { QueryFn } from "../types";

const KID = "test-reg-k1";
const SUB = "33333333-3333-4333-8333-333333333333";
const SID = "44444444-4444-4444-8444-444444444444";
const LOCAL_ID = "55555555-5555-4555-8555-555555555555";

let sk: PlatformSigningKey;
let publicKeysJson: string;
let jwks: JwksResolver;

beforeAll(async () => {
  const pair = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const pub = await exportJWK(pair.publicKey);
  const publicJwk = { kty: "OKP", crv: "Ed25519", x: pub.x, kid: KID, alg: "EdDSA", use: "sig" };
  publicKeysJson = JSON.stringify({ keys: [publicJwk] });
  sk = { key: pair.privateKey as CryptoKey, kid: KID, publicJwk };
  jwks = createJwksResolver({ publicKeysJson })!;
});

async function mint(over: Partial<AccessTokenInput> = {}): Promise<string> {
  const input: AccessTokenInput = {
    aud: "forensic",
    sub: SUB,
    preferred_username: "reg.officer",
    roles: ["investigating_officer"],
    scope: { tenant: "ap", nodes: ["ap/guntur"] },
    postings: [{ path: "ap/guntur", rank: "SI", rank_level: 5, designation: "Sub-Inspector" }],
    sid: SID,
    auth_time: Math.floor(Date.now() / 1000) - 60,
    ...over,
  };
  return (await mintAccessToken(sk, input, new Date())).token;
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  delete process.env.PLATFORM_TOKEN_PUBLIC_KEYS;
});

/** Actor directory where reg.officer already exists under LOCAL_ID (D-P1-8 username mapping). */
function directory(sql: string[]): QueryFn {
  return (async (text: string) => {
    sql.push(text);
    if (text === ACTOR_BY_USERNAME_SQL) return { rows: [{ user_id: LOCAL_ID, user_type: "OFFICER", unit_id: null }] };
    return { rows: [] };
  }) as QueryFn;
}

describe("registerPlatformAuth(app, {audience, queryFn, ...})", () => {
  it("defaults: public health paths, platformJwksFromEnv, usernameMappedUpsertActor", async () => {
    expect([...PLATFORM_PUBLIC_ROUTES]).toEqual(["/health", "/ready"]);
    process.env.PLATFORM_TOKEN_PUBLIC_KEYS = publicKeysJson;
    const sql: string[] = [];
    app = Fastify();
    await app.register(cookie);
    registerPlatformAuth(app, { audience: "forensic", queryFn: directory(sql) });
    app.get("/health", async () => ({ status: "ok" }));
    app.get("/ready", async () => ({ status: "ok" }));
    app.get("/api/v1/me", async (req) => ({ userId: req.authUser?.userId, username: req.authUser?.username }));
    await app.ready();

    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/ready?probe=1" })).statusCode).toBe(200);

    const missing = await app.inject({ method: "GET", url: "/api/v1/me" });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error.code).toBe("TOKEN_MISSING");
    expect(sql).toEqual([]);

    const token = await mint();
    const ok = await app.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: `Bearer ${token}` } });
    expect(ok.statusCode).toBe(200);
    // usernameMappedUpsertActor resolved the existing local actor (its user_id, not the token sub).
    expect(ok.json()).toEqual({ userId: LOCAL_ID, username: "reg.officer" });
    expect(sql[0]).toBe(ACTOR_BY_USERNAME_SQL);

    const cookieOk = await app.inject({ method: "GET", url: "/api/v1/me", cookies: { "pp_at_forensic": token } });
    expect(cookieOk.statusCode).toBe(200);

    const otherAud = await app.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: `Bearer ${await mint({ aud: "dopams" })}` } });
    expect(otherAud.statusCode).toBe(401);
    expect(otherAud.json().error.code).toBe("TOKEN_AUDIENCE");
  });

  it("explicit jwks, publicRoutes and upsertActor override the defaults", async () => {
    const seen: string[] = [];
    app = Fastify();
    registerPlatformAuth(app, {
      audience: "forensic",
      queryFn: (async () => ({ rows: [] })) as QueryFn,
      jwks,
      publicRoutes: ["/open"],
      upsertActor: async (actor) => {
        seen.push(actor.username);
        return { userType: "ADMIN" };
      },
    });
    app.get("/open", async () => ({ open: true }));
    app.get("/health", async () => ({ status: "ok" }));
    app.get("/api/v1/me", async (req) => ({ userType: req.authUser?.userType }));
    await app.ready();

    expect((await app.inject({ method: "GET", url: "/open" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(401);
    const r = await app.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: `Bearer ${await mint()}` } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ userType: "ADMIN" });
    expect(seen).toEqual(["reg.officer"]);
  });

  it("refuses to start in production without a platform JWKS", () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(() => registerPlatformAuth(Fastify(), { audience: "forensic", queryFn: (async () => ({ rows: [] })) as QueryFn }))
        .toThrow(/JWKS missing/);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});

describe("registerPlatformAuth + registerStepUpEnforcement on platform tokens", () => {
  async function build(): Promise<FastifyInstance> {
    const a = Fastify();
    registerPlatformAuth(a, { audience: "forensic", queryFn: directory([]), jwks });
    registerStepUpEnforcement(a, [{ method: "DELETE", pattern: /^\/api\/v1\/evidence\//, actionType: "evidence_delete" }]);
    a.delete("/api/v1/evidence/:id", async () => ({ ctx: currentStepUp() }));
    await a.ready();
    return a;
  }

  it("no stepup_at claim -> 403 STEP_UP_REQUIRED", async () => {
    app = await build();
    const r = await app.inject({ method: "DELETE", url: "/api/v1/evidence/1", headers: { authorization: `Bearer ${await mint()}` } });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toMatchObject({ code: "STEP_UP_REQUIRED", action: "evidence_delete" });
  });

  it("fresh stepup_at claim -> handler sees {stepupAt, sid} via currentStepUp()", async () => {
    app = await build();
    const stepupAt = Math.floor(Date.now() / 1000) - 30;
    const r = await app.inject({ method: "DELETE", url: "/api/v1/evidence/1", headers: { authorization: `Bearer ${await mint({ stepup_at: stepupAt })}` } });
    expect(r.statusCode).toBe(200);
    expect(r.json().ctx).toEqual({ stepupAt, sid: SID });
  });

  it("no token on a privileged route -> 401 TOKEN_MISSING (auth first, step-up second)", async () => {
    app = await build();
    const r = await app.inject({ method: "DELETE", url: "/api/v1/evidence/1" });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe("TOKEN_MISSING");
  });
});
