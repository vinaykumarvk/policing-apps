// ADR-006 D-P7-5 (p7-contract.md section 5): createInternalCallerGuard and the calling-side ID token helpers.
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertInternalCaller,
  createGoogleIdTokenProvider,
  createInternalCallerGuard,
  delegationTokenRequestOn,
  idTokenAudienceOf,
  internalCallerEmails,
  internalCallerHeaders,
  type InternalCallerGuardOptions,
} from "../auth/internal-auth";

const AUD = "https://dopams-api.test";
const KAVACH = "kavach-run@test-project.iam.gserviceaccount.com";
const OTHER = "intruder@other-project.iam.gserviceaccount.com";
const EMAILS = JSON.stringify({ "kavach-api": KAVACH, "dopams-api": "dopams-run@test-project.iam.gserviceaccount.com" });
const REQUIRED = { INTERNAL_CALLER_AUTH: "required", INTERNAL_CALLER_EMAILS: EMAILS };

const verifyToken = vi.fn(async (token: string, audience: string) => {
  if (audience !== AUD) throw new Error("aud");
  if (token === "id-kavach") return { email: KAVACH, email_verified: true };
  if (token === "id-kavach-upper") return { email: KAVACH.toUpperCase(), email_verified: true };
  if (token === "id-other") return { email: OTHER, email_verified: true };
  if (token === "id-unverified") return { email: KAVACH, email_verified: false };
  if (token === "id-noemail") return { sub: "123", email_verified: true };
  throw new Error("bad token");
});

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  verifyToken.mockClear();
});

async function mk(env: NodeJS.ProcessEnv, extra: Partial<InternalCallerGuardOptions> = {}): Promise<FastifyInstance> {
  app = Fastify();
  const guard = createInternalCallerGuard({ callers: ["kavach-api"], audience: AUD, verifyToken, env, ...extra });
  app.get("/api/v1/ai-outputs", { preHandler: guard }, async (request) => ({ auth: request.headers.authorization ?? null }));
  await app.ready();
  return app;
}
const code = (body: string) => (JSON.parse(body) as { error?: { code?: string } }).error?.code;

describe("createInternalCallerGuard (INTERNAL_CALLER_AUTH=required)", () => {
  it("401 INTERNAL_CALLER_TOKEN_MISSING without X-Serverless-Authorization", async () => {
    const a = await mk(REQUIRED);
    const r = await a.inject({ url: "/api/v1/ai-outputs", headers: { authorization: "Bearer user-dlg" } });
    expect(r.statusCode).toBe(401);
    expect(JSON.parse(r.body)).toEqual({ error: { code: "INTERNAL_CALLER_TOKEN_MISSING", message: expect.any(String) } });
    expect(verifyToken).not.toHaveBeenCalled();
  });
  it("never accepts the ID token from Authorization", async () => {
    const a = await mk(REQUIRED);
    const r = await a.inject({ url: "/api/v1/ai-outputs", headers: { authorization: "Bearer id-kavach" } });
    expect(r.statusCode).toBe(401);
    expect(code(r.body)).toBe("INTERNAL_CALLER_TOKEN_MISSING");
  });
  it("401 INTERNAL_CALLER_TOKEN_MISSING for a non-bearer header", async () => {
    const a = await mk(REQUIRED);
    const r = await a.inject({ url: "/api/v1/ai-outputs", headers: { "x-serverless-authorization": "Basic abc" } });
    expect(code(r.body)).toBe("INTERNAL_CALLER_TOKEN_MISSING");
  });
  it("401 INTERNAL_CALLER_TOKEN_INVALID when verification fails", async () => {
    const a = await mk(REQUIRED);
    const r = await a.inject({ url: "/api/v1/ai-outputs", headers: { "x-serverless-authorization": "Bearer garbage" } });
    expect(r.statusCode).toBe(401);
    expect(code(r.body)).toBe("INTERNAL_CALLER_TOKEN_INVALID");
  });
  it("401 INTERNAL_CALLER_TOKEN_INVALID when no audience is configured", async () => {
    app = Fastify();
    const guard = createInternalCallerGuard({ callers: ["kavach-api"], verifyToken, env: REQUIRED });
    app.get("/x", { preHandler: guard }, async () => ({ ok: true }));
    const r = await app.inject({ url: "/x", headers: { "x-serverless-authorization": "Bearer id-kavach" } });
    expect(code(r.body)).toBe("INTERNAL_CALLER_TOKEN_INVALID");
  });
  it("takes the audience from INTERNAL_CALLER_AUDIENCE by default", async () => {
    app = Fastify();
    const guard = createInternalCallerGuard({ callers: ["kavach-api"], verifyToken, env: { ...REQUIRED, INTERNAL_CALLER_AUDIENCE: AUD } });
    app.get("/x", { preHandler: guard }, async () => ({ ok: true }));
    const r = await app.inject({ url: "/x", headers: { "x-serverless-authorization": "Bearer id-kavach" } });
    expect(r.statusCode).toBe(200);
    expect(verifyToken).toHaveBeenCalledWith("id-kavach", AUD);
  });
  it("403 INTERNAL_CALLER_FORBIDDEN for another service account, an unverified email or no email", async () => {
    const a = await mk(REQUIRED);
    for (const t of ["id-other", "id-unverified", "id-noemail"]) {
      const r = await a.inject({ url: "/api/v1/ai-outputs", headers: { "x-serverless-authorization": `Bearer ${t}` } });
      expect(r.statusCode, t).toBe(403);
      expect(code(r.body), t).toBe("INTERNAL_CALLER_FORBIDDEN");
    }
  });
  it("403 for a mapped deployable that is not among the route's callers", async () => {
    const a = await mk({ ...REQUIRED, INTERNAL_CALLER_EMAILS: JSON.stringify({ "dopams-api": KAVACH }) });
    const r = await a.inject({ url: "/api/v1/ai-outputs", headers: { "x-serverless-authorization": "Bearer id-kavach" } });
    expect(r.statusCode).toBe(403);
  });
  it("admits the allowed caller and leaves Authorization (the on-behalf-of token) untouched", async () => {
    const a = await mk(REQUIRED);
    const r = await a.inject({ url: "/api/v1/ai-outputs", headers: { "x-serverless-authorization": "Bearer id-kavach", authorization: "Bearer user-dlg" } });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ auth: "Bearer user-dlg" });
    const r2 = await a.inject({ url: "/api/v1/ai-outputs", headers: { "x-serverless-authorization": "Bearer id-kavach-upper" } });
    expect(r2.statusCode).toBe(200);
  });
  it("fails closed on a missing or unparsable INTERNAL_CALLER_EMAILS", async () => {
    for (const v of [undefined, "not json", "[]", '"x"']) {
      const a = await mk({ INTERNAL_CALLER_AUTH: "required", ...(v !== undefined ? { INTERNAL_CALLER_EMAILS: v } : {}) });
      const r = await a.inject({ url: "/api/v1/ai-outputs", headers: { "x-serverless-authorization": "Bearer id-kavach" } });
      expect(r.statusCode, String(v)).toBe(403);
      await a.close();
      app = undefined;
    }
  });
});

describe("createInternalCallerGuard (not enforced)", () => {
  it("passes untouched unless INTERNAL_CALLER_AUTH is 'required'", async () => {
    for (const v of [undefined, "", "optional", "REQUIRED"]) {
      const a = await mk({ INTERNAL_CALLER_EMAILS: EMAILS, ...(v !== undefined ? { INTERNAL_CALLER_AUTH: v } : {}) });
      const r = await a.inject({ url: "/api/v1/ai-outputs" });
      expect(r.statusCode, String(v)).toBe(200);
      await a.close();
      app = undefined;
    }
    expect(verifyToken).not.toHaveBeenCalled();
  });
  it("guards only the requests when() selects", async () => {
    const a = await mk(REQUIRED, { when: (req) => String(req.headers.authorization ?? "").includes("dlg") });
    expect((await a.inject({ url: "/api/v1/ai-outputs", headers: { authorization: "Bearer officer-at" } })).statusCode).toBe(200);
    expect((await a.inject({ url: "/api/v1/ai-outputs", headers: { authorization: "Bearer dlg" } })).statusCode).toBe(401);
  });
  it("reads process.env per request when env is not given", async () => {
    vi.stubEnv("INTERNAL_CALLER_AUTH", "");
    app = Fastify();
    app.get("/x", { preHandler: createInternalCallerGuard({ callers: ["kavach-api"], audience: AUD, verifyToken }) }, async () => ({ ok: true }));
    expect((await app.inject({ url: "/x" })).statusCode).toBe(200);
    vi.stubEnv("INTERNAL_CALLER_AUTH", "required");
    expect((await app.inject({ url: "/x" })).statusCode).toBe(401);
    vi.unstubAllEnvs();
  });
});

describe("internal caller helpers", () => {
  it("internalCallerEmails parses the JSON map (lower-cased) and denies anything else", () => {
    expect(internalCallerEmails({ INTERNAL_CALLER_EMAILS: JSON.stringify({ "kavach-api": ` ${KAVACH.toUpperCase()} `, x: 3 }) })).toEqual({ "kavach-api": KAVACH });
    expect(internalCallerEmails({})).toEqual({});
    expect(internalCallerEmails({ INTERNAL_CALLER_EMAILS: "{" })).toEqual({});
  });
  it("assertInternalCaller does not match inherited keys", () => {
    expect(() => assertInternalCaller({ email: "x@y", email_verified: true }, ["constructor"], {})).toThrow();
    expect(assertInternalCaller({ email: KAVACH, email_verified: true }, ["kavach-api"], { "kavach-api": KAVACH })).toBe("kavach-api");
  });
  it("delegationTokenRequestOn selects delegation-token requests on the prefix only", () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const jwt = (typ: string) => `${b64({ alg: "EdDSA", typ })}.${b64({ iss: "platform-api", sub: "u" })}.sig`;
    const when = delegationTokenRequestOn("/api/v1/ai-outputs");
    const r = (url: string, authorization?: string) => ({ url, headers: authorization ? { authorization } : {} }) as never;
    expect(when(r("/api/v1/ai-outputs?status=PENDING_REVIEW", `Bearer ${jwt("dlg+jwt")}`))).toBe(true);
    expect(when(r("/api/v1/ai-outputs/abc/signoff", `Bearer ${jwt("dlg+jwt")}`))).toBe(true);
    expect(when(r("/api/v1/ai-outputs", `Bearer ${jwt("at+jwt")}`))).toBe(false);
    expect(when(r("/api/v1/ai-outputs"))).toBe(false);
    expect(when(r("/api/v1/ai-outputsx", `Bearer ${jwt("dlg+jwt")}`))).toBe(false);
    expect(when(r("/api/v1/subjects", `Bearer ${jwt("dlg+jwt")}`))).toBe(false);
  });
  it("idTokenAudienceOf is the target origin", () => {
    expect(idTokenAudienceOf("https://dopams-api-xyz.a.run.app/api/v1/ai-outputs?x=1")).toBe("https://dopams-api-xyz.a.run.app");
  });
  it("internalCallerHeaders adds X-Serverless-Authorization only when required", async () => {
    const provider = vi.fn(async (aud: string) => `tok-for-${aud}`);
    expect(await internalCallerHeaders("https://a.test/p", provider, {})).toEqual({});
    expect(provider).not.toHaveBeenCalled();
    expect(await internalCallerHeaders("https://a.test/p", provider, { INTERNAL_CALLER_AUTH: "required" })).toEqual({
      "X-Serverless-Authorization": "Bearer tok-for-https://a.test",
    });
  });
  it("createGoogleIdTokenProvider reuses one ID token client per audience (no network: injected source)", async () => {
    const getRequestHeaders = vi.fn(async () => new Headers({ authorization: "Bearer minted-id-token" }));
    const source = { getIdTokenClient: vi.fn(async () => ({ getRequestHeaders })) };
    const provider = createGoogleIdTokenProvider(source);
    expect(await provider("https://a.test")).toBe("minted-id-token");
    expect(await provider("https://a.test")).toBe("minted-id-token");
    await provider("https://b.test");
    expect(source.getIdTokenClient).toHaveBeenCalledTimes(2);
    expect(getRequestHeaders).toHaveBeenCalledTimes(3);
  });
  it("createGoogleIdTokenProvider rejects without a bearer and retries a failed client", async () => {
    const source = {
      getIdTokenClient: vi.fn()
        .mockRejectedValueOnce(new Error("metadata unavailable"))
        .mockResolvedValue({ getRequestHeaders: async () => new Headers() }),
    };
    const provider = createGoogleIdTokenProvider(source);
    await expect(provider("https://a.test")).rejects.toThrow(/metadata/);
    await expect(provider("https://a.test")).rejects.toThrow(/no bearer/);
    expect(source.getIdTokenClient).toHaveBeenCalledTimes(2);
  });
});
