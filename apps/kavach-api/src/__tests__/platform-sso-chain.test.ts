// Cross-service chain (TS-FR012-INT-02 "launch for kavach delivers launch token + aud=kavach token (900 s) in the
// fragment"; FR-008-tests TC-052 + TC-UI-011 API part; AT-FR008-E03 token path): platform-api's REAL launch router
// (apps/platform-api/src/auth/launch-routes.ts) mints both tokens for an SP posted at Guntur, and kavach-api's exchange
// accepts exactly what the platform put in the fragment. Per-run Ed25519 key; kavach DB as kavach_api.
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createJwksResolver, loadSigningKey } from "@policing-platform/authz";
import { generateTestKeyPair, publicKeysJson } from "../../../../packages/authz/src/__tests__/helpers";
import { createLaunchRouter } from "../../../platform-api/src/auth/launch-routes";
import { mintPlatformClaims, type PlatformUser } from "../../../platform-api/src/auth/identity";
import { findRoleTemplate } from "../../../platform-api/src/auth/role-templates";
import { buildTestApp, exchange, GUNTUR, sessionCookie } from "./helpers";

let apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const a of apps) await a.close();
  apps = [];
});

function apOfficer(username: string): PlatformUser {
  const t = findRoleTemplate("ap_officer")!;
  return {
    userId: `user-${randomUUID()}`,
    username,
    passwordHash: "unused",
    totpSecret: "unused",
    displayName: "SP Guntur",
    persona: t.persona,
    tenantId: t.tenantId,
    orgId: t.orgId,
    unitIds: t.unitIds,
    orgScope: t.orgScope,
    jurisdiction: t.jurisdiction,
    clearance: t.clearance,
    assignment: t.assignment,
    purposeAllowed: t.purposeAllowed,
    status: "active",
  };
}

describe("platform /domains/kavach → kavach-ui fragment → kavach-api exchange", () => {
  it("the fragment's launch + delegation tokens establish a Guntur-scoped KAVACH session; replaying them fails", async () => {
    const pair = await generateTestKeyPair();
    const signingKey = await loadSigningKey(await pair.privateJwkJson());
    const now = new Date();
    const user = apOfficer(`sp_gnt_${randomUUID().slice(0, 8)}`);
    const claims = mintPlatformClaims({
      user,
      entitlements: findRoleTemplate("ap_officer")!.entitlements,
      sessionId: randomUUID(),
      mfaVerifiedAt: now.toISOString(),
      now,
      activePostings: [{ nodePath: GUNTUR, nodeLevel: "DISTRICT", nodeNameEn: "Guntur", roleTemplate: "sp", isAdditionalCharge: false }],
    });
    const router = createLaunchRouter({ targets: { kavach: "https://kavach.test/kavach/" }, signingKey, now: () => now });
    const res = await router.handle(new Request("http://platform/domains/kavach"), claims, user.username, undefined, {
      delegationRoles: async () => ["ap_officer", "sp"],
    });
    expect(res?.status).toBe(302);
    const location = res!.headers.get("location")!;
    expect(location.startsWith("https://kavach.test/kavach/#sso=")).toBe(true);
    const frag = new URLSearchParams(new URL(location).hash.slice(1));

    const app = await buildTestApp({ pair, jwks: createJwksResolver({ publicKeysJson: publicKeysJson(pair) })! });
    apps.push(app);
    const body = { token: frag.get("sso")!, delegationToken: frag.get("dlg")! };
    const ok = await exchange(app, body);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().user).toMatchObject({ username: user.username, roles: ["ap_officer", "sp"], scopePaths: [GUNTUR] });
    const me = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie: sessionCookie(ok) } });
    expect(me.json().scopePaths).toEqual([GUNTUR]);
    const replay = await exchange(app, body);
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error).toBe("PLATFORM_SSO_TOKEN_REPLAYED");
  });
});
