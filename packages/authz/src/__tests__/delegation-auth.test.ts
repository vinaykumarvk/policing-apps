// SU-DELEGATION-TOKEN createDelegationAuth (Gate C att. 3 F-005; LLD FR-012 §4.10; TS-FR012-INT-02 domain-app clauses):
// a platform delegation token is a request credential ONLY on /api/v1/ai-outputs* of the audience app; every other use,
// every non-EdDSA / unsigned / tampered / expired / wrong-audience token and an unknown subject are refused.
// Keys are generated per run; only public JWKs leave the key pair.
import { SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { createJwksResolver, mintDelegationToken, type JwksResolver } from "../delegation";
import { createDelegationAuth, looksLikeDelegationToken } from "../delegation-auth";
import { generateTestKeyPair, publicKeysJson, unsignedToken, type TestKeyPair } from "./helpers";

const NOW = new Date("2026-12-03T10:00:00Z");
const POSTINGS = [{ path: "ap.rng_guntur.dst_2814", rank: "SP", rank_level: 4 as const, designation: "Superintendent of Police" }];

let pair: TestKeyPair;
let foreign: TestKeyPair; // different key, SAME kid
let jwks: JwksResolver;

beforeAll(async () => {
  pair = await generateTestKeyPair();
  foreign = await generateTestKeyPair(pair.kid);
  jwks = createJwksResolver({ publicKeysJson: publicKeysJson(pair) })!;
});

interface Captured {
  status?: number;
  body?: { error?: string; statusCode?: number };
}

function run(token: string | null, url = "/api/v1/ai-outputs/subjects/legal_mapping%3Ax/signoff", users: Record<string, string> = { "sp.guntur": "u-1" }) {
  const hook = createDelegationAuth("dopams", {
    jwks,
    routePrefix: "/api/v1/ai-outputs",
    now: () => NOW,
    findLocalUser: async (username) => (users[username] ? { userId: users[username], userType: "OFFICER", unitId: null } : null),
  });
  const req: Record<string, unknown> & { url: string; headers: Record<string, string> } = {
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  };
  const out: Captured = {};
  const reply = {
    code(s: number) {
      out.status = s;
      return reply;
    },
    send(b: unknown) {
      out.body = b as Captured["body"];
      return reply;
    },
  };
  return hook(req as never, reply).then(() => ({ out, req }));
}

const mint = (o: { aud?: "dopams" | "forensic" | "social-media" | "kavach"; sub?: string; key?: TestKeyPair; now?: Date; ttl?: number } = {}) =>
  mintDelegationToken(
    { username: o.sub ?? "sp.guntur", postings: POSTINGS, roles: ["sp"] },
    o.aud ?? "dopams",
    (o.key ?? pair).privateKey,
    (o.key ?? pair).kid,
    o.now ?? NOW,
    o.ttl ?? 300,
  ).then((t) => t.token);

describe("createDelegationAuth (dopams-api / forensic-api / social-media-api delegation credential)", () => {
  it("valid aud=dopams token on /api/v1/ai-outputs*: principal = claims copied unchanged (source delegation), local user mapped", async () => {
    const { out, req } = await run(await mint());
    expect(out.status).toBeUndefined();
    expect(req.signoffPrincipalSource).toBe("delegation");
    expect(req.signoffPrincipal).toMatchObject({ username: "sp.guntur", source: "delegation", scopePaths: ["ap.rng_guntur.dst_2814"], postings: POSTINGS, roles: ["sp"] });
    expect(req.authUser).toMatchObject({ userId: "u-1", roles: ["sp"], scopePaths: ["ap.rng_guntur.dst_2814"], postings: POSTINGS });
  });

  it("no bearer or an app session token (not a platform token): untouched — the session middleware decides", async () => {
    for (const t of [null, "not-a-jwt", await new SignJWT({ userId: "u" }).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode("s".repeat(32)))]) {
      const { out, req } = await run(t);
      expect(out.status).toBeUndefined();
      expect(req.signoffPrincipal).toBeUndefined();
    }
  });

  it("a platform access token (typ at+jwt, ADR-006 D-P1-2) is not a delegation token: untouched on and off the prefix", async () => {
    const at = await new SignJWT({ iss: "platform-api", aud: "dopams", sub: "u", preferred_username: "sp.guntur" })
      .setProtectedHeader({ alg: "EdDSA", typ: "at+jwt", kid: pair.kid })
      .sign(pair.privateKey);
    expect(looksLikeDelegationToken(at)).toBe(false);
    for (const url of ["/api/v1/alerts", "/api/v1/ai-outputs?limit=5"]) {
      const { out, req } = await run(at, url);
      expect(out.status).toBeUndefined();
      expect(req.signoffPrincipal).toBeUndefined();
    }
  });

  it("a delegation token used outside /api/v1/ai-outputs* → 403 DELEGATION_TOKEN_AUDIENCE", async () => {
    const t = await mint();
    for (const url of ["/api/v1/alerts", "/api/v1/ai-outputsX", "/api/v1/legal/mappings/x/confirm"]) {
      const { out, req } = await run(t, url);
      expect(out.status).toBe(403);
      expect(out.body?.error).toBe("DELEGATION_TOKEN_AUDIENCE");
      expect(req.signoffPrincipal).toBeUndefined();
    }
  });

  it("wrong audience (kavach, forensic) → 403 DELEGATION_TOKEN_AUDIENCE; expired → 401 DELEGATION_TOKEN_EXPIRED", async () => {
    for (const aud of ["kavach", "forensic"] as const) {
      const { out } = await run(await mint({ aud }));
      expect([out.status, out.body?.error]).toEqual([403, "DELEGATION_TOKEN_AUDIENCE"]);
    }
    const old = await mint({ now: new Date(NOW.getTime() - 400_000), ttl: 300 });
    const { out } = await run(old);
    expect([out.status, out.body?.error]).toEqual([401, "DELEGATION_TOKEN_EXPIRED"]);
  });

  it("tampered, foreign key with the same kid, alg none, HS256 with typ dlg+jwt, missing kid → 401 DELEGATION_TOKEN_INVALID", async () => {
    const good = await mint();
    const [h, p, s] = good.split(".");
    const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as Record<string, unknown>;
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...claims, jurisdiction: ["ap"] })).toString("base64url")}.${s}`;
    const forged = await mint({ key: foreign });
    const none = unsignedToken(claims, { alg: "none", typ: "dlg+jwt", kid: pair.kid });
    const hs = await new SignJWT(claims).setProtectedHeader({ alg: "HS256", typ: "dlg+jwt", kid: pair.kid }).sign(new TextEncoder().encode("x".repeat(32)));
    const noKid = await new SignJWT(claims).setProtectedHeader({ alg: "EdDSA", typ: "dlg+jwt" }).sign(pair.privateKey);
    for (const t of [tampered, forged, none, hs, noKid]) {
      expect(looksLikeDelegationToken(t)).toBe(true);
      const { out, req } = await run(t);
      expect([out.status, out.body?.error]).toEqual([401, "DELEGATION_TOKEN_INVALID"]);
      expect(req.signoffPrincipal).toBeUndefined();
    }
  });

  it("unknown subject (no local account by exact username) → 403 PLATFORM_SSO_NO_LOCAL_USER, no fallback", async () => {
    const { out, req } = await run(await mint({ sub: "SP.Guntur" }));
    expect([out.status, out.body?.error]).toEqual([403, "PLATFORM_SSO_NO_LOCAL_USER"]);
    expect(req.authUser).toBeUndefined();
  });

  it("no verification keys configured → 503 PLATFORM_SSO_NOT_CONFIGURED (fail closed)", async () => {
    const hook = createDelegationAuth("dopams", { jwks: null, routePrefix: "/api/v1/ai-outputs", findLocalUser: async () => null });
    const out: Captured = {};
    const reply = { code: (s: number) => ((out.status = s), reply), send: (b: unknown) => ((out.body = b as Captured["body"]), reply) };
    await hook({ url: "/api/v1/ai-outputs", headers: { authorization: `Bearer ${await mint()}` } } as never, reply as never);
    expect([out.status, out.body?.error]).toEqual([503, "PLATFORM_SSO_NOT_CONFIGURED"]);
  });
});
