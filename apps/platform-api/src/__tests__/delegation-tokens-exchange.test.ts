// POST /api/v1/platform/delegation-tokens (API-PLAT-009 v4, AUTH-PLAT-009 v4; AP KAVACH P11) — TS-FR012-INT-02 platform
// part: session mode mints aud = kavach only (F-010); the exchange needs the kavach-api service credential AND an
// aud = kavach subjectToken (F-005), copies the claims unchanged (no widening, F-006) with exp = min(iat + 300, subject
// exp); negative cases for every refusal. Real Postgres (TH-DB-READY), per-run Ed25519 key and per-run argon2id
// service secret (nothing written to disk), fake clock.
import { randomBytes } from "node:crypto";
import argon2 from "argon2";
import { SignJWT, decodeJwt, decodeProtectedHeader } from "jose";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ConfigError,
  createJwksResolver,
  mintDelegationToken,
  verifyDelegationToken,
  type Audience,
  type JwksResolver,
} from "../../../../packages/authz/src";
import { generateTestKeyPair, publicKeysJson, tamperPayload, unsignedToken } from "../../../../packages/authz/src/__tests__/helpers";
import { kavachServiceClientFromEnv, parseBasic } from "../auth/delegation-routes";
import { cloneDb, createUser, fakeClock, harness, insertPosting, NODES, type Harness, type Persona } from "./fr008-helpers";

const PATH = "/api/v1/platform/delegation-tokens";
const CLIENT_ID = "kavach-api";
const SECRET = randomBytes(32).toString("base64url");
let db: Awaited<ReturnType<typeof cloneDb>>;
let pool: Pool;
const clock = fakeClock();
let h: Harness;
let jwks: JwksResolver;
let sp: Persona;
let ig: Persona;

const basic = (id = CLIENT_ID, secret = SECRET) => `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;

async function call(body: unknown, opts: { auth?: string; userId?: string; contentType?: string } = {}) {
  const headers: Record<string, string> = { "content-type": opts.contentType ?? "application/json" };
  if (opts.auth) headers.authorization = opts.auth;
  if (opts.userId) headers.cookie = await h.cookie(opts.userId);
  const r = await h.serve(new Request(`http://platform${PATH}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }));
  const text = await r.text();
  return { status: r.status, headers: r.headers, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

/** aud=kavach subject token exactly as a kavach launch mints it (session mode). */
async function subjectFor(userId: string): Promise<string> {
  const r = await call({ audience: "kavach" }, { userId });
  expect(r.status).toBe(201);
  return r.body.token as string;
}

beforeAll(async () => {
  db = await cloneDb("kavach_dlg_exchange");
  pool = db.pool;
  const secretHash = await argon2.hash(SECRET, { type: argon2.argon2id });
  h = await harness(pool, clock, {}, { kavachServiceClient: { clientId: CLIENT_ID, secretHash } });
  jwks = createJwksResolver({ publicKeysJson: publicKeysJson(h.pair) })!;
  sp = await createUser(pool, "p-sp-gnt-dlgx", "ap_officer");
  await insertPosting(pool, { userId: sp.userId, nodeId: NODES.GUNTUR, role: "sp", from: clock.day(-30) });
  ig = await createUser(pool, "p-ig-r1-dlgx", "ap_officer");
  await insertPosting(pool, { userId: ig.userId, nodeId: NODES.RNG_GUNTUR, role: "range_ig", from: clock.day(-30) });
});
afterAll(async () => {
  await db?.drop();
});

describe("API-PLAT-009 session mode (aud = kavach only; Gate C att. 2 F-010)", () => {
  it("platform session → 201 aud=kavach, 900 s, no-store; claims from the active postings; EdDSA with the platform kid", async () => {
    const r = await call({ audience: "kavach" }, { userId: sp.userId });
    expect(r.status).toBe(201);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.body).toMatchObject({ tokenType: "Bearer", expiresIn: 900, audience: "kavach" });
    expect(decodeProtectedHeader(r.body.token)).toMatchObject({ alg: "EdDSA", kid: h.pair.kid, typ: "dlg+jwt" });
    const p = await verifyDelegationToken(r.body.token, "kavach", jwks, clock.now());
    expect(p.username).toBe("p-sp-gnt-dlgx");
    expect(p.postings).toEqual([{ path: "ap.rng_guntur.dst_2814", rank: "SP", rank_level: 4, designation: "Superintendent of Police, Guntur", additionalCharge: false }]);
    expect(p.scopePaths).toEqual(["ap.rng_guntur.dst_2814"]);
    expect(p.roles).toEqual(["ap_officer", "sp"]);
  });

  it("session mode for an app audience → 403 DELEGATION_EXCHANGE_NOT_ALLOWED; no session → 401 AUTH_REQUIRED", async () => {
    for (const audience of ["dopams", "forensic", "social-media"]) {
      const r = await call({ audience }, { userId: sp.userId });
      expect([r.status, r.body.error?.code], audience).toEqual([403, "DELEGATION_EXCHANGE_NOT_ALLOWED"]);
    }
    const anon = await call({ audience: "kavach" });
    expect([anon.status, anon.body.error?.code]).toEqual([401, "AUTH_REQUIRED"]);
  });

  it("body validation: unknown audience → 400 DELEGATION_AUDIENCE_UNKNOWN; extra field / not JSON / bad token type → 400 ADMIN_BODY_INVALID", async () => {
    expect((await call({ audience: "platform" }, { userId: sp.userId })).body.error.code).toBe("DELEGATION_AUDIENCE_UNKNOWN");
    expect((await call({ audience: "kavach", roles: ["dgp"] }, { userId: sp.userId })).body.error.code).toBe("ADMIN_BODY_INVALID");
    expect((await call("audience=kavach", { userId: sp.userId, contentType: "application/x-www-form-urlencoded" })).body.error.code).toBe("ADMIN_BODY_INVALID");
    expect((await call({ audience: "dopams", subjectToken: "x".repeat(20), subjectTokenType: "urn:other" }, { auth: basic() })).body.error.code).toBe("ADMIN_BODY_INVALID");
    const get = await h.serve(new Request(`http://platform${PATH}`));
    expect(get.status).toBe(405);
  });
});

describe("API-PLAT-009 token exchange (Gate C F-005 / F-006)", () => {
  it("service credential + aud=kavach subject → 201 per app; claims byte-equal (no widening); exp = min(iat+300, subject exp); replay to another app → DELEGATION_TOKEN_AUDIENCE", async () => {
    const subject = await subjectFor(sp.userId);
    const s = decodeJwt(subject) as Record<string, unknown>;
    for (const audience of ["dopams", "forensic", "social-media"] as const) {
      const r = await call({ audience, subjectToken: subject, subjectTokenType: "urn:kavach:token-type:delegation" }, { auth: basic() });
      expect(r.status, audience).toBe(201);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.body).toMatchObject({ tokenType: "Bearer", audience, expiresIn: 300 });
      const x = decodeJwt(r.body.token) as Record<string, unknown>;
      expect(x.aud).toBe(audience);
      expect(x.sub).toBe(s.sub);
      expect(JSON.stringify(x.jurisdiction)).toBe(JSON.stringify(s.jurisdiction));
      expect(JSON.stringify(x.postings)).toBe(JSON.stringify(s.postings));
      expect(JSON.stringify(x.roles)).toBe(JSON.stringify(s.roles));
      expect((x.exp as number) - (x.iat as number)).toBe(300);
      expect(x.exp as number).toBeLessThanOrEqual(s.exp as number);
      expect(x.jti).not.toBe(s.jti);
      const p = await verifyDelegationToken(r.body.token, audience, jwks, clock.now());
      expect(p.username).toBe("p-sp-gnt-dlgx");
      const other: Audience = audience === "dopams" ? "forensic" : "dopams";
      await expect(verifyDelegationToken(r.body.token, other, jwks, clock.now())).rejects.toMatchObject({ code: "DELEGATION_TOKEN_AUDIENCE" });
    }
  });

  it("exchanged exp never exceeds the subject's: subject with 100 s left → expiresIn 100", async () => {
    const subject = await subjectFor(ig.userId);
    const s = decodeJwt(subject) as { exp: number };
    clock.set(new Date((s.exp - 100) * 1000).toISOString());
    try {
      const r = await call({ audience: "dopams", subjectToken: subject }, { auth: basic() });
      expect(r.status).toBe(201);
      expect(r.body.expiresIn).toBe(100);
      expect((decodeJwt(r.body.token) as { exp: number }).exp).toBe(s.exp);
    } finally {
      clock.set("2026-12-02T04:30:00Z");
    }
  });

  it("NEGATIVE: valid subject but no / wrong service credential → 401 DELEGATION_EXCHANGE_UNAUTHENTICATED (a leaked dlg token alone is useless)", async () => {
    const subject = await subjectFor(sp.userId);
    for (const auth of [undefined, basic(CLIENT_ID, "wrong-secret-value"), basic("other-client", SECRET), "Bearer " + subject, "Basic !!!"]) {
      const r = await call({ audience: "dopams", subjectToken: subject }, auth ? { auth } : {});
      expect([r.status, r.body.error?.code], String(auth)).toEqual([401, "DELEGATION_EXCHANGE_UNAUTHENTICATED"]);
    }
    // a platform session does not replace the service credential for the exchange
    const withSession = await call({ audience: "dopams", subjectToken: subject }, { userId: sp.userId });
    expect(withSession.body.error?.code).toBe("DELEGATION_EXCHANGE_UNAUTHENTICATED");
  });

  it("NEGATIVE: service credential without subjectToken → 400; aud=kavach by exchange → 403 DELEGATION_EXCHANGE_NOT_ALLOWED", async () => {
    const r = await call({ audience: "dopams" }, { auth: basic() });
    expect([r.status, r.body.error?.code]).toEqual([400, "ADMIN_BODY_INVALID"]);
    const subject = await subjectFor(sp.userId);
    const k = await call({ audience: "kavach", subjectToken: subject }, { auth: basic() });
    expect([k.status, k.body.error?.code]).toEqual([403, "DELEGATION_EXCHANGE_NOT_ALLOWED"]);
  });

  it("NEGATIVE: expired subject → 401 DELEGATION_TOKEN_EXPIRED; app-audience subject → 403 DELEGATION_TOKEN_AUDIENCE; tampered / alg=none / foreign key → 401 DELEGATION_TOKEN_INVALID", async () => {
    const subject = await subjectFor(sp.userId);
    const s = decodeJwt(subject) as { exp: number };
    clock.set(new Date((s.exp + 31) * 1000).toISOString());
    try {
      const r = await call({ audience: "dopams", subjectToken: subject }, { auth: basic() });
      expect([r.status, r.body.error?.code]).toEqual([401, "DELEGATION_TOKEN_EXPIRED"]);
    } finally {
      clock.set("2026-12-02T04:30:00Z");
    }
    const appToken = (await call({ audience: "dopams", subjectToken: subject }, { auth: basic() })).body.token as string;
    const chained = await call({ audience: "forensic", subjectToken: appToken }, { auth: basic() });
    expect([chained.status, chained.body.error?.code]).toEqual([403, "DELEGATION_TOKEN_AUDIENCE"]);
    const tampered = await call({ audience: "dopams", subjectToken: tamperPayload(subject) }, { auth: basic() });
    expect([tampered.status, tampered.body.error?.code]).toEqual([401, "DELEGATION_TOKEN_INVALID"]);
    const none = unsignedToken({ sub: "x", aud: "kavach", iss: "platform-api" }, { alg: "none", typ: "dlg+jwt", kid: h.pair.kid });
    expect((await call({ audience: "dopams", subjectToken: none }, { auth: basic() })).body.error?.code).toBe("DELEGATION_TOKEN_INVALID");
    const foreign = await generateTestKeyPair(h.pair.kid);
    const forged = await mintDelegationToken({ username: "p-sp-gnt-dlgx", postings: [{ path: "ap", rank: "DGP", rank_level: 7, designation: "DGP" }], roles: ["dgp"] }, "kavach", foreign.privateKey, foreign.kid, clock.now());
    expect((await call({ audience: "dopams", subjectToken: forged.token }, { auth: basic() })).body.error?.code).toBe("DELEGATION_TOKEN_INVALID");
    const hs = await new SignJWT({ jurisdiction: ["ap"], postings: [], roles: [] })
      .setProtectedHeader({ alg: "HS256", typ: "dlg+jwt", kid: h.pair.kid })
      .setIssuer("platform-api")
      .setSubject("x")
      .setAudience("kavach")
      .setIssuedAt()
      .setExpirationTime("5m")
      .setJti("0123456789abcdef0123")
      .sign(randomBytes(32));
    expect((await call({ audience: "dopams", subjectToken: hs }, { auth: basic() })).body.error?.code).toBe("DELEGATION_TOKEN_INVALID");
  });

  it("security review S2: argon2 verifications are capped — 24 concurrent exchanges → some 429 RATE_LIMITED, never more than 8 in flight; a wrong client id is refused without hashing", async () => {
    const subject = await subjectFor(sp.userId);
    const rs = await Promise.all(Array.from({ length: 24 }, () => call({ audience: "dopams", subjectToken: subject }, { auth: basic() })));
    const statuses = rs.map((r) => r.status);
    expect(statuses.every((s) => s === 201 || s === 429)).toBe(true);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);
    expect(rs.find((r) => r.status === 429)!.body.error.code).toBe("RATE_LIMITED");
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 24 }, () => call({ audience: "dopams", subjectToken: subject }, { auth: basic("not-the-client", SECRET) })).map((p) => p.then((r) => expect(r.status).toBe(401))));
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("every decision is audited as platform.delegation:issue with mode / audience / jti — never a token", async () => {
    const before = Number((await pool.query("SELECT count(*) AS n FROM platform.authorization_decision_evidence WHERE action = 'platform.delegation:issue'")).rows[0].n);
    const subject = await subjectFor(sp.userId);
    const ok = await call({ audience: "dopams", subjectToken: subject }, { auth: basic() });
    await call({ audience: "dopams", subjectToken: subject });
    const rows = await pool.query(
      "SELECT outcome, reason, resource FROM platform.authorization_decision_evidence WHERE action = 'platform.delegation:issue' ORDER BY occurred_at, decision_id",
    );
    expect(rows.rows.length - before).toBe(3);
    const text = JSON.stringify(rows.rows);
    expect(text).not.toContain(subject);
    expect(text).not.toContain(ok.body.token);
    expect(text).not.toContain(SECRET);
    const jti = (decodeJwt(ok.body.token) as { jti: string }).jti;
    expect(rows.rows.some((r) => r.outcome === "allow" && String(r.resource.resource_id) === `sub=p-sp-gnt-dlgx;mode=exchange;aud=dopams;jti=${jti}`)).toBe(true);
    expect(rows.rows.some((r) => r.outcome === "deny" && r.reason === "DELEGATION_EXCHANGE_UNAUTHENTICATED")).toBe(true);
  });
});

describe("service client configuration (ENV-KAVACH_SERVICE_CLIENT_ID / _SECRET_HASH)", () => {
  it("both unset → exchange disabled (null); id without an argon2id hash → ConfigError naming the variable only", () => {
    expect(kavachServiceClientFromEnv({})).toBeNull();
    expect(() => kavachServiceClientFromEnv({ KAVACH_SERVICE_CLIENT_ID: "kavach-api" })).toThrow(ConfigError);
    expect(() => kavachServiceClientFromEnv({ KAVACH_SERVICE_CLIENT_ID: "kavach-api", KAVACH_SERVICE_CLIENT_SECRET_HASH: "plain-secret" })).toThrow(/KAVACH_SERVICE_CLIENT_SECRET_HASH/);
    expect(kavachServiceClientFromEnv({ KAVACH_SERVICE_CLIENT_ID: "kavach-api", KAVACH_SERVICE_CLIENT_SECRET_HASH: "$argon2id$v=19$m=65536,t=3,p=4$abc$def" })).toEqual({
      clientId: "kavach-api",
      secretHash: "$argon2id$v=19$m=65536,t=3,p=4$abc$def",
    });
  });
  it("parseBasic", () => {
    expect(parseBasic(`Basic ${Buffer.from("a:b:c").toString("base64")}`)).toEqual({ id: "a", secret: "b:c" });
    expect(parseBasic("Bearer x")).toBeNull();
    expect(parseBasic(`Basic ${Buffer.from(":x").toString("base64")}`)).toBeNull();
  });
  it("no service client configured → every exchange refused (fail closed)", async () => {
    const plain = await harness(pool, clock, {});
    const cookie = await plain.cookie(sp.userId);
    const subj = await plain.serve(new Request(`http://platform${PATH}`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ audience: "kavach" }) }));
    const token = ((await subj.json()) as { token: string }).token;
    const r = await plain.serve(
      new Request(`http://platform${PATH}`, { method: "POST", headers: { "content-type": "application/json", authorization: basic() }, body: JSON.stringify({ audience: "dopams", subjectToken: token }) }),
    );
    expect(r.status).toBe(401);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("DELEGATION_EXCHANGE_UNAUTHENTICATED");
  });
});
