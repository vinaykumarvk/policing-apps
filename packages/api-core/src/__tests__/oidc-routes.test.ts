/**
 * AP KAVACH P12 security repair P12-R4 (amendment AM-P05-M2): the OIDC callback of the domain apps answers { user } only;
 * the session JWT is set solely as the HttpOnly session cookie. Without the option the previous body is unchanged.
 */
import { describe, it, expect } from "vitest";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { createOidcRoutes } from "../routes/oidc-routes";
import type { AuthMiddleware } from "../middleware/auth-middleware";
import type { OidcAuth } from "../auth/oidc-auth";

const SESSION_JWT = "header.payload.signature-p12-r4";

async function build(omitTokenInBody?: boolean) {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  const auth = {
    generateToken: () => SESSION_JWT,
    setAuthCookie: (reply: { setCookie: (n: string, v: string, o: object) => void }, token: string) =>
      reply.setCookie("session", token, { httpOnly: true, sameSite: "strict", path: "/" }),
  } as unknown as AuthMiddleware;
  const oidc = {
    exchangeCode: async () => ({ idToken: "id-token" }),
    verifyIdToken: async () => ({ userId: "u-1", userType: "OFFICER", roles: ["SUPERVISOR"], unitId: null }),
    ensureLocalUser: async () => undefined,
    getAuthorizationUrl: async () => "http://idp.invalid/authorize",
  } as unknown as OidcAuth;
  await createOidcRoutes({ auth, oidc, ...(omitTokenInBody !== undefined ? { omitTokenInBody } : {}) })(app);
  await app.ready();
  return app;
}

const callback = (app: Awaited<ReturnType<typeof build>>) =>
  app.inject({ method: "GET", url: "/api/v1/auth/oidc/callback?code=c&state=s", cookies: { oidc_state: "s", oidc_nonce: "n" } });

describe("OIDC callback session delivery (P12-R4, AM-P05-M2)", () => {
  it("omitTokenInBody: the JSON body carries no token; the session JWT is only in the HttpOnly cookie", async () => {
    const app = await build(true);
    const res = await callback(app);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toEqual({ user: expect.objectContaining({ userId: "u-1" }) });
    expect(res.payload).not.toContain(SESSION_JWT);
    const set = String(res.headers["set-cookie"] ?? "");
    expect(set).toContain(`session=${SESSION_JWT}`);
    expect(set).toMatch(/HttpOnly/i);
    await app.close();
  });

  it("without the option the previous { user, token } body is unchanged (other apps)", async () => {
    const app = await build();
    const res = await callback(app);
    expect(JSON.parse(res.payload).token).toBe(SESSION_JWT);
    await app.close();
  });
});
