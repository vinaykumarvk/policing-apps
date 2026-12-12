// ADR-006 P6-02 (D-P6-2, closes D-P2-8): platform-api mints at+jwt for the external apps' audiences "iqw" and
// "knowledge" exactly like the in-repo domains: POST /api/v1/platform/auth/token {audience} → cookie pp_at_<aud>
// (Path=/api/<aud>/), and the token's roles are that audience's platform_app_role keys (the apps' own role names, as the
// P6-02 import scripts grant them). Signing keys are generated per run; the TOTP secret is the public RFC 6238 vector.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createJwksResolver, verifyAccessToken, type AccessTokenClaims, type JwksResolver } from "../../../../../packages/authz/src";
import { generateTestKeyPair, publicKeysJson, type TestKeyPair } from "../../../../../packages/authz/src/__tests__/helpers";
import type { AppRoleStore } from "../app-role-store";
import { createAuthGateway, type AuthGateway } from "../gateway";
import { gatewayOptionsFromEnv } from "../gateway-env";
import { createInMemorySessionStore } from "../session-store";
import { TOKEN_PATH } from "../token-routes";
import { NOW, PASSWORD, SESSION_SECRET, cookieOf, currentCode, loginRequest, personaStore } from "../../__tests__/fr015-helpers";

const ANALYST = "user-forensic_analyst";

/** In-memory platform_app_role rows keyed user → audience → role keys (listRolesFor is all the token route reads). */
function appRoles(grants: Record<string, Record<string, string[]>>): AppRoleStore {
  const unused = async (): Promise<never> => {
    throw new Error("not used by the token endpoint");
  };
  return {
    listRolesFor: async (userId, audience) => [...(grants[userId]?.[audience] ?? [])].sort(),
    listGrants: unused,
    grant: unused,
    revoke: unused,
  };
}

let pair: TestKeyPair;
let jwks: JwksResolver;

beforeAll(async () => {
  pair = await generateTestKeyPair();
  jwks = createJwksResolver({ publicKeysJson: publicKeysJson(pair) })!;
});

async function gatewayWith(roles: AppRoleStore): Promise<AuthGateway> {
  return createAuthGateway(
    await gatewayOptionsFromEnv(
      { PLATFORM_SESSION_SECRET: SESSION_SECRET, PLATFORM_TOKEN_SIGNING_KEY: await pair.privateJwkJson() },
      { store: personaStore(), now: () => NOW, secureCookies: false, appRoleStore: roles, sessionStore: createInMemorySessionStore() },
    ),
  );
}

async function signIn(g: AuthGateway): Promise<string> {
  const response = await g.handleAuthRoute(loginRequest({ username: "forensic_analyst", password: PASSWORD, totp: await currentCode(NOW) }));
  expect(response?.status).toBe(200);
  return cookieOf(response);
}

const requestToken = (g: AuthGateway, cookie: string, audience: string) =>
  g.handleAuthRoute(
    new Request(`http://platform${TOKEN_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ audience }),
    }),
  );

function tokenOf(response: Response | null, audience: string): string {
  const line = (response?.headers.getSetCookie() ?? []).find((c) => c.startsWith(`pp_at_${audience}=`));
  expect(line, `pp_at_${audience} cookie`).toBeDefined();
  return line!.split(";")[0].slice(`pp_at_${audience}=`.length);
}

async function claimsOf(response: Response | null, audience: string): Promise<AccessTokenClaims> {
  const verified = await verifyAccessToken(tokenOf(response, audience), { audience, jwks, now: NOW });
  expect(verified.ok).toBe(true);
  return (verified as { ok: true; claims: AccessTokenClaims }).claims;
}

describe("ADR-006 D-P6-2: at+jwt for the iqw and knowledge audiences with roles from platform_app_role", () => {
  let gateway: AuthGateway;
  let cookie: string;

  beforeEach(async () => {
    gateway = await gatewayWith(
      appRoles({
        [ANALYST]: { iqw: ["System_Admin", "SHO"], knowledge: ["viewer", "editor"], forensic: ["FORENSIC_ANALYST"] },
      }),
    );
    cookie = await signIn(gateway);
  });

  it("iqw: 200, aud iqw, roles = the iqw platform_app_role keys (IQW UserRole names), cookie Path=/api/iqw/", async () => {
    const response = await requestToken(gateway, cookie, "iqw");
    expect(response?.status).toBe(200);
    expect(await response!.clone().json()).toEqual({ audience: "iqw", expires_at: new Date(NOW.getTime() + 300_000).toISOString() });
    const claims = await claimsOf(response, "iqw");
    expect(claims).toMatchObject({ iss: "platform-api", aud: "iqw", sub: ANALYST, roles: ["SHO", "System_Admin"] });
    const [line] = response!.headers.getSetCookie();
    expect(line).toMatch(/^pp_at_iqw=[^;]+; HttpOnly; SameSite=Strict; Path=\/api\/iqw\/; Max-Age=300$/);
  });

  it("knowledge: 200, aud knowledge, roles = the knowledge platform_app_role keys, cookie Path=/api/knowledge/", async () => {
    const response = await requestToken(gateway, cookie, "knowledge");
    expect(response?.status).toBe(200);
    const claims = await claimsOf(response, "knowledge");
    expect(claims).toMatchObject({ aud: "knowledge", sub: ANALYST, roles: ["editor", "viewer"] });
    const [line] = response!.headers.getSetCookie();
    expect(line).toMatch(/^pp_at_knowledge=[^;]+; HttpOnly; SameSite=Strict; Path=\/api\/knowledge\/; Max-Age=300$/);
  });

  it("audience-bound: an iqw token is refused as knowledge or dopams, and a knowledge token as iqw", async () => {
    const iqw = tokenOf(await requestToken(gateway, cookie, "iqw"), "iqw");
    const knowledge = tokenOf(await requestToken(gateway, cookie, "knowledge"), "knowledge");
    for (const [token, other] of [[iqw, "knowledge"], [iqw, "dopams"], [knowledge, "iqw"]] as const) {
      expect(await verifyAccessToken(token, { audience: other, jwks, now: NOW })).toEqual({ ok: false, code: "TOKEN_AUDIENCE" });
    }
  });

  it("403 AUDIENCE_NOT_ENTITLED and no cookie without a platform_app_role on that audience", async () => {
    const g = await gatewayWith(appRoles({ [ANALYST]: { iqw: ["IO"] } }));
    const c = await signIn(g);
    const refused = await requestToken(g, c, "knowledge");
    expect(refused?.status).toBe(403);
    expect(((await refused!.json()) as { error: { code: string } }).error.code).toBe("AUDIENCE_NOT_ENTITLED");
    expect(refused!.headers.getSetCookie()).toEqual([]);
    expect((await claimsOf(await requestToken(g, c, "iqw"), "iqw")).roles).toEqual(["IO"]);
  });
});
