// ADR-006 P1-01: platform access token (at+jwt) contract — round trip, schema, and hostile input.
// Keys are generated per run (G-P1-005); hostile tokens are built with jose directly, not with mintAccessToken.
import { randomUUID } from "node:crypto";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { CompactSign, SignJWT, base64url, type JWK } from "jose";
import { describe, expect, it, beforeAll } from "vitest";
import * as authz from "../index";
import {
  ACCESS_TOKEN_AUDIENCES,
  ACCESS_TOKEN_CLAIMS_SCHEMA,
  ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS,
  ACCESS_TOKEN_MAX_AGE_SECONDS,
  ACCESS_TOKEN_TTL_SECONDS,
  ACCESS_TOKEN_TYP,
  AccessTokenClaimsError,
  accessTokenCookieName,
  mintAccessToken,
  validateAccessTokenClaims,
  verifyAccessToken,
  type AccessTokenInput,
} from "../access-token";
import { createJwksResolver, mintDelegationToken, type JwksResolver, type PlatformSigningKey } from "../delegation";
import { generateTestKeyPair, launchClaims, publicKeysJson, signLaunch, type TestKeyPair } from "./helpers";
import schemaFile from "../schemas/platform-access-token.v1.json";

const NOW = new Date("2026-12-09T10:00:00Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);

let pair: TestKeyPair;
let other: TestKeyPair;
let sk: PlatformSigningKey;
let jwks: JwksResolver;

beforeAll(async () => {
  pair = await generateTestKeyPair("at-k1");
  other = await generateTestKeyPair("at-k2");
  sk = { key: pair.privateKey, kid: pair.kid, publicJwk: pair.publicJwk };
  jwks = createJwksResolver({ publicKeysJson: publicKeysJson(pair) })!;
});

function input(over: Partial<AccessTokenInput> = {}): AccessTokenInput {
  return {
    aud: "dopams",
    sub: "user-0001",
    preferred_username: "officer.one",
    roles: ["investigating_officer"],
    scope: { tenant: "ap", nodes: ["ap.guntur"] },
    postings: [{ path: "ap.guntur", rank: "SI", rank_level: 5, designation: "SHO", additionalCharge: false }],
    sid: randomUUID(),
    auth_time: NOW_S - 120,
    ...over,
  };
}

/** A full payload as an issuer would produce it (iat = now - 5 by default). */
function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  const iat = NOW_S - 5;
  return {
    iss: "platform-api", ...input(), iat, exp: iat + ACCESS_TOKEN_TTL_SECONDS, jti: randomUUID(), ...over,
  };
}

function withoutKey(p: Record<string, unknown>, k: string): Record<string, unknown> {
  const { [k]: _drop, ...rest } = p;
  return rest;
}

/** Signs an arbitrary payload with an arbitrary protected header (EdDSA by default). */
async function sign(p: Record<string, unknown>, header: Record<string, unknown> = {}, key: CryptoKey = pair.privateKey) {
  return new CompactSign(new TextEncoder().encode(JSON.stringify(p)))
    .setProtectedHeader({ alg: "EdDSA", kid: pair.kid, typ: ACCESS_TOKEN_TYP, ...header } as never)
    .sign(key);
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const verify = (token: unknown, audience = "dopams", now = NOW) => verifyAccessToken(token, { audience, jwks, now });

describe("access token constants (D-P1-1, D-P1-2)", () => {
  it("pins typ, lifetimes, tolerance and the audiences (six domains + entity-registry, read-models, raise112)", () => {
    expect(ACCESS_TOKEN_TYP).toBe("at+jwt");
    expect(ACCESS_TOKEN_TTL_SECONDS).toBe(300);
    expect(ACCESS_TOKEN_MAX_AGE_SECONDS).toBe(300);
    expect(ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS).toBe(30);
    expect([...ACCESS_TOKEN_AUDIENCES].sort()).toEqual(
      ["dopams", "entity-registry", "forensic", "iqw", "kavach", "knowledge", "raise112", "read-models", "social-media"],
    );
    // D-P5-1: audiences are services.json ids; the read side is "read-models", never "read-side".
    expect(ACCESS_TOKEN_AUDIENCES as readonly string[]).not.toContain("read-side");
  });

  it("D-P5-1: mints and verifies entity-registry (reviewer, viewer) and read-models (viewer) tokens", async () => {
    for (const [aud, roles] of [["entity-registry", ["reviewer", "viewer"]], ["read-models", ["viewer"]]] as const) {
      const minted = await mintAccessToken(sk, input({ aud, roles: [...roles] }), NOW);
      const r = await verify(minted.token, aud);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.claims).toMatchObject({ aud, roles: [...roles] });
      expect(await verify(minted.token, "dopams")).toEqual({ ok: false, code: "TOKEN_AUDIENCE" });
    }
    await expect(mintAccessToken(sk, input({ aud: "read-side" as never }), NOW)).rejects.toThrow();
  });

  it("names the cookie pp_at_<audience> with the hyphen kept", () => {
    expect(accessTokenCookieName("social-media")).toBe("pp_at_social-media");
    expect(accessTokenCookieName("dopams")).toBe("pp_at_dopams");
  });

  it("is exported from the package index next to the delegation exports; the launch exports are retired (P1-07)", () => {
    expect(typeof authz.verifyAccessToken).toBe("function");
    expect(typeof authz.mintAccessToken).toBe("function");
    expect(typeof authz.mintDelegationToken).toBe("function");
    expect(typeof authz.verifyPlatformToken).toBe("function");
    expect(authz.DELEGATION_TOKEN_TYP).toBe("dlg+jwt");
    expect("mintLaunchToken" in authz).toBe(false);
    expect("LAUNCH_TOKEN_TYP" in authz).toBe(false);
  });
});

describe("mintAccessToken -> verifyAccessToken round trip", () => {
  it.each([...ACCESS_TOKEN_AUDIENCES])("aud %s", async (aud) => {
    const minted = await mintAccessToken(sk, input({ aud, stepup_at: NOW_S - 60 }), NOW);
    expect(minted.exp - minted.iat).toBe(300);
    expect(minted.iat).toBe(NOW_S);
    const r = await verify(minted.token, aud);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.claims).toMatchObject({
      iss: "platform-api", aud, sub: "user-0001", preferred_username: "officer.one", roles: ["investigating_officer"],
      scope: { tenant: "ap", nodes: ["ap.guntur"] }, stepup_at: NOW_S - 60, iat: NOW_S, exp: NOW_S + 300, jti: minted.jti,
    });
    // ... and is refused by every other audience.
    for (const otherAud of ACCESS_TOKEN_AUDIENCES.filter((a) => a !== aud)) {
      expect(await verify(minted.token, otherAud)).toEqual({ ok: false, code: "TOKEN_AUDIENCE" });
    }
  });

  it("writes header {alg EdDSA, kid, typ at+jwt}", async () => {
    const { token } = await mintAccessToken(sk, input(), NOW);
    const header = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString());
    expect(header).toEqual({ alg: "EdDSA", kid: "at-k1", typ: "at+jwt" });
  });

  it("omits stepup_at when not given", async () => {
    const { token } = await mintAccessToken(sk, input(), NOW);
    const r = await verify(token);
    expect(r.ok && "stepup_at" in r.claims).toBe(false);
  });

  it("does not alias caller arrays", async () => {
    const roles = ["investigating_officer"];
    const { token } = await mintAccessToken(sk, input({ roles }), NOW);
    roles.push("platform_administrator");
    const r = await verify(token);
    expect(r.ok && r.claims.roles).toEqual(["investigating_officer"]);
  });
});

describe("mintAccessToken validates claims against the schema before signing", () => {
  const bad: Array<[string, Partial<AccessTokenInput> | ((i: AccessTokenInput) => unknown)]> = [
    ["unknown audience", { aud: "platform" as never }],
    ["empty sub", { sub: "" }],
    ["sid not a uuid", { sid: "abc" }],
    ["roles not an array", { roles: "admin" as never }],
    ["duplicate roles", { roles: ["a", "a"] }],
    ["scope without nodes", { scope: { tenant: "ap" } as never }],
    ["extra scope member", { scope: { tenant: "ap", nodes: [], admin: true } as never }],
    ["non-integer auth_time", { auth_time: 1.5 }],
    ["auth_time in the future", { auth_time: NOW_S + 10 }],
    ["stepup_at in the future", { stepup_at: NOW_S + 10 }],
    ["extra claim", (i) => ({ ...i, userId: "x" })],
    ["posting without path", { postings: [{ rank: "SI" } as never] }],
    ["caller-set jti", (i) => ({ ...i, jti: "chosen" })],
    ["caller-set exp", (i) => ({ ...i, exp: NOW_S + 86400 })],
    ["caller-set iss", (i) => ({ ...i, iss: "platform-api" })],
  ];
  it.each(bad)("%s -> AccessTokenClaimsError", async (_name, change) => {
    const claims = typeof change === "function" ? change(input()) : input(change);
    await expect(mintAccessToken(sk, claims as AccessTokenInput, NOW)).rejects.toBeInstanceOf(AccessTokenClaimsError);
  });

  it("error carries paths only, never values", async () => {
    const err = await mintAccessToken(sk, input({ sub: "", preferred_username: "secret-name-" + "x".repeat(300) }), NOW).catch((e) => e);
    expect(err).toBeInstanceOf(AccessTokenClaimsError);
    expect(String(err.message)).not.toContain("secret-name");
  });
});

describe("verifyAccessToken: hostile input (never throws)", () => {
  it("accepts a well-formed token signed outside mintAccessToken", async () => {
    const p = payload();
    const r = await verify(await sign(p));
    expect(r).toEqual({ ok: true, claims: p });
  });

  it("alg none -> TOKEN_INVALID", async () => {
    const t = `${b64({ alg: "none", typ: "at+jwt", kid: pair.kid })}.${b64(payload())}.`;
    expect(await verify(t)).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(await verify(`${b64({ alg: "none", typ: "at+jwt", kid: pair.kid })}.${b64(payload())}.AAAA`)).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("HS256 signed with the public key bytes -> TOKEN_INVALID (algorithm confusion)", async () => {
    const pubBytes = base64url.decode(pair.publicJwk.x as string);
    const jwkBytes = new TextEncoder().encode(JSON.stringify(pair.publicJwk));
    for (const secret of [pubBytes, jwkBytes]) {
      const t = await new SignJWT(withoutKey(withoutKey(payload(), "iat"), "exp"))
        .setProtectedHeader({ alg: "HS256", kid: pair.kid, typ: "at+jwt" })
        .setIssuedAt(NOW_S - 5).setExpirationTime(NOW_S + 295).sign(secret);
      expect(await verify(t)).toEqual({ ok: false, code: "TOKEN_INVALID" });
    }
  });

  it("signed by a key outside the JWKS (same kid) -> TOKEN_INVALID", async () => {
    expect(await verify(await sign(payload(), {}, other.privateKey))).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("unknown kid / missing kid -> TOKEN_INVALID", async () => {
    expect(await verify(await sign(payload(), { kid: "nope" }))).toEqual({ ok: false, code: "TOKEN_INVALID" });
    const noKid = await new CompactSign(new TextEncoder().encode(JSON.stringify(payload())))
      .setProtectedHeader({ alg: "EdDSA", typ: "at+jwt" }).sign(pair.privateKey);
    expect(await verify(noKid)).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("embedded jwk / jku header -> TOKEN_INVALID even when the signature is valid", async () => {
    expect(await verify(await sign(payload(), { jwk: other.publicJwk as JWK }))).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(await verify(await sign(payload(), { jku: "https://attacker.example/jwks.json" }))).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it.each(["JWT", "launch+jwt", "dlg+jwt", "application/at+jwt", "AT+JWT"])("typ %s -> TOKEN_TYPE", async (typ) => {
    expect(await verify(await sign(payload(), { typ }))).toEqual({ ok: false, code: "TOKEN_TYPE" });
  });

  it("missing typ -> TOKEN_TYPE", async () => {
    const t = await new CompactSign(new TextEncoder().encode(JSON.stringify(payload())))
      .setProtectedHeader({ alg: "EdDSA", kid: pair.kid }).sign(pair.privateKey);
    expect(await verify(t)).toEqual({ ok: false, code: "TOKEN_TYPE" });
  });

  it("a launch+jwt (retired format) and a real delegation token signed with the platform key are refused as access tokens", async () => {
    const launch = await signLaunch(launchClaims({ a: "dopams", u: "officer.one" }, NOW), { key: sk.key, kid: sk.kid });
    expect(await verify(launch)).toEqual({ ok: false, code: "TOKEN_TYPE" });
    const dlg = await mintDelegationToken({ username: "officer.one", postings: [], roles: ["x"] }, "dopams", sk.key, sk.kid, NOW);
    expect(await verify(dlg.token)).toEqual({ ok: false, code: "TOKEN_TYPE" });
  });

  it("forged token with a wrong typ never earns TOKEN_TYPE (signature first)", async () => {
    expect(await verify(await sign(payload(), { typ: "launch+jwt" }, other.privateKey))).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("wrong iss -> TOKEN_INVALID", async () => {
    expect(await verify(await sign(payload({ iss: "dopams" })))).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(await verify(await sign(withoutKey(payload(), "iss"))))
      .toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("wrong aud / two audiences / one-element array -> TOKEN_AUDIENCE", async () => {
    expect(await verify(await sign(payload({ aud: "forensic" })))).toEqual({ ok: false, code: "TOKEN_AUDIENCE" });
    expect(await verify(await sign(payload({ aud: ["dopams", "forensic"] })))).toEqual({ ok: false, code: "TOKEN_AUDIENCE" });
    expect(await verify(await sign(payload({ aud: ["dopams"] })))).toEqual({ ok: false, code: "TOKEN_AUDIENCE" });
  });

  it("missing aud or non-string aud -> TOKEN_INVALID", async () => {
    expect(await verify(await sign(withoutKey(payload(), "aud")))).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(await verify(await sign(payload({ aud: 7 })))).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("verifier configured with an audience outside the six -> TOKEN_INVALID", async () => {
    const t = await sign(payload({ aud: "dopams" }));
    expect(await verifyAccessToken(t, { audience: "platform", jwks, now: NOW })).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("expiry honours the 30 s tolerance", async () => {
    const iat = NOW_S - 300;
    const t = await sign(payload({ iat, exp: NOW_S }));
    expect((await verify(t, "dopams", new Date((NOW_S + 29) * 1000))).ok).toBe(true);
    expect(await verify(t, "dopams", new Date((NOW_S + 30) * 1000))).toEqual({ ok: false, code: "TOKEN_EXPIRED" });
    expect(await verify(await sign(payload({ iat: NOW_S - 900, exp: NOW_S - 600 })))).toEqual({ ok: false, code: "TOKEN_EXPIRED" });
  });

  it("iat older than max age (+ tolerance) -> TOKEN_EXPIRED even when exp is in the future", async () => {
    expect(await verify(await sign(payload({ iat: NOW_S - 1200, exp: NOW_S + 60 })))).toEqual({ ok: false, code: "TOKEN_EXPIRED" });
    expect(await verify(await sign(payload({ iat: NOW_S - 331, exp: NOW_S + 60 })))).toEqual({ ok: false, code: "TOKEN_EXPIRED" });
  });

  it("lifetime longer than 300 s, iat in the future, exp <= iat -> TOKEN_INVALID", async () => {
    expect(await verify(await sign(payload({ iat: NOW_S, exp: NOW_S + 3600 })))).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(await verify(await sign(payload({ iat: NOW_S + 120, exp: NOW_S + 400 })))).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(await verify(await sign(payload({ iat: NOW_S, exp: NOW_S })))).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(await verify(await sign(payload({ exp: "never" })))).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(await verify(await sign(withoutKey(payload(), "iat")))).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("auth_time / stepup_at in the future -> TOKEN_INVALID", async () => {
    expect(await verify(await sign(payload({ auth_time: NOW_S + 3600 })))).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(await verify(await sign(payload({ stepup_at: NOW_S + 3600 })))).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it.each(["sid", "roles", "scope", "sub", "preferred_username", "postings", "auth_time", "jti"])(
    "missing %s -> TOKEN_INVALID", async (claim) => {
      expect(await verify(await sign(withoutKey(payload(), claim)))).toEqual({ ok: false, code: "TOKEN_INVALID" });
    },
  );

  it("claims outside the closed schema -> TOKEN_INVALID", async () => {
    for (const over of [
      { userId: "x" }, { roles: "admin" }, { roles: [1] }, { scope: { tenant: "ap", nodes: [], extra: 1 } },
      { scope: { tenant: "", nodes: [] } }, { sid: "not-a-uuid" }, { postings: [{}] }, { stepup_at: -1 },
      { roles: Array.from({ length: 65 }, (_, i) => `r${i}`) },
    ]) {
      expect(await verify(await sign(payload(over as Record<string, unknown>)))).toEqual({ ok: false, code: "TOKEN_INVALID" });
    }
  });

  it("tampered payload (role escalation) -> TOKEN_INVALID", async () => {
    const [h, , s] = (await sign(payload())).split(".");
    const t = `${h}.${b64(payload({ roles: ["platform_administrator"] }))}.${s}`;
    expect(await verify(t)).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("tampered header (typ swapped after signing) -> TOKEN_INVALID", async () => {
    const [, p, s] = (await sign(payload(), { typ: "dlg+jwt" })).split(".");
    expect(await verify(`${b64({ alg: "EdDSA", kid: pair.kid, typ: "at+jwt" })}.${p}.${s}`)).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("payload that is not a JSON object -> TOKEN_INVALID", async () => {
    for (const body of ["[1,2]", "null", "42", "not json", "\"str\""]) {
      const t = await new CompactSign(new TextEncoder().encode(body))
        .setProtectedHeader({ alg: "EdDSA", kid: pair.kid, typ: "at+jwt" }).sign(pair.privateKey);
      expect(await verify(t)).toEqual({ ok: false, code: "TOKEN_INVALID" });
    }
  });

  it.each([
    ["empty", ""], ["garbage", "not.a.jwt"], ["two parts", "abc.def"], ["four parts", "a.b.c.d"], ["spaces", "a b.c.d"],
    ["bearer prefix", "Bearer x.y.z"], ["undefined", undefined], ["null", null], ["number", 42], ["object", { token: "x" }],
    ["oversized", `${"a".repeat(9000)}.b.c`], ["header not json", `${Buffer.from("{{").toString("base64url")}.e30.AA`],
  ])("%s -> TOKEN_INVALID", async (_name, token) => {
    expect(await verify(token)).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("missing JWKS or a JWKS that throws -> TOKEN_INVALID, never a throw", async () => {
    const t = await sign(payload());
    expect(await verifyAccessToken(t, { audience: "dopams", jwks: null, now: NOW })).toEqual({ ok: false, code: "TOKEN_INVALID" });
    const throwing = (async () => { throw new Error("jwks down"); }) as unknown as JwksResolver;
    expect(await verifyAccessToken(t, { audience: "dopams", jwks: throwing, now: NOW })).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(await verifyAccessToken(t, undefined as never)).toEqual({ ok: false, code: "TOKEN_INVALID" });
  });

  it("defaults now to the current time", async () => {
    const { token } = await mintAccessToken(sk, input({ auth_time: Math.floor(Date.now() / 1000) - 10 }), new Date());
    expect((await verifyAccessToken(token, { audience: "dopams", jwks })).ok).toBe(true);
  });
});

describe("claims schema file", () => {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const ajvValidate = ajv.compile(schemaFile);

  it("is the schema the module validates against", () => {
    expect(ACCESS_TOKEN_CLAIMS_SCHEMA).toEqual(schemaFile);
    expect(schemaFile.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect([...schemaFile.properties.aud.enum].sort()).toEqual([...ACCESS_TOKEN_AUDIENCES].sort());
  });

  it("built-in validator agrees with Ajv 2020-12 (strict) on valid and invalid payloads", () => {
    const samples: unknown[] = [
      payload(), payload({ stepup_at: NOW_S }), payload({ postings: [] }), payload({ roles: [] }),
      payload({ postings: [{ path: "ap.x", rank: null, rank_level: null, designation: null }] }),
      withoutKey(payload(), "sid"), payload({ aud: ["dopams"] }), payload({ aud: "platform" }), payload({ iss: "x" }),
      payload({ extra: 1 }), payload({ roles: ["a", "a"] }), payload({ sid: "nope" }), payload({ iat: 1.5 }),
      payload({ postings: [{ path: "ap.x", rank_level: 9 }] }), payload({ postings: [{ path: "ap.x", foo: 1 }] }),
      payload({ scope: { tenant: "ap", nodes: [""] } }), payload({ jti: "" }), payload({ sub: "x".repeat(256) }),
      payload({ preferred_username: "é".repeat(255) }), [], null, "str", 7,
    ];
    for (const s of samples) {
      expect(validateAccessTokenClaims(s).length === 0, JSON.stringify(s)?.slice(0, 120)).toBe(ajvValidate(s) === true);
    }
  });
});
