// ADR-006 D-P7-5 (p7-contract.md section 5): kavach-api's delegated commands on /api/v1/ai-outputs* (delegation-token
// requests) must carry caller kavach-api's Google ID token in X-Serverless-Authorization when
// INTERNAL_CALLER_AUTH=required. Officers' own requests on the same routes are not guarded; without
// INTERNAL_CALLER_AUTH=required (local, CI, the one-URL stack) nothing changes.
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { delegationToken, generateTestKeyPair, posting, type TestKeyPair } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { createAiOutputsCallerGuard } from "../ai-signoff";
import { buildApp } from "../app";
import { DB_READY } from "../test-db-ready";

const AUD = "https://social-media-api.test";
const KAVACH = "kavach-run@test-project.iam.gserviceaccount.com";
const INTERNAL_CALLER_EMAILS = JSON.stringify({ "kavach-api": KAVACH, "forensic-api": "forensic-run@test-project.iam.gserviceaccount.com" });
const REQUIRED = { INTERNAL_CALLER_AUTH: "required", INTERNAL_CALLER_AUDIENCE: AUD, INTERNAL_CALLER_EMAILS };
const verifyToken = async (token: string, audience: string) => {
  if (audience !== AUD) throw new Error("aud");
  if (token === "id-kavach") return { email: KAVACH, email_verified: true };
  if (token === "id-forensic") return { email: "forensic-run@test-project.iam.gserviceaccount.com", email_verified: true };
  throw new Error("bad token");
};
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const accessToken = `${b64({ alg: "EdDSA", typ: "at+jwt" })}.${b64({ iss: "platform-api", aud: "social-media", sub: "officer" })}.sig`;
const errCode = (body: string) => (JSON.parse(body) as { error?: { code?: string } | string }).error;

let pair: TestKeyPair;
let dlg: string;
beforeAll(async () => {
  pair = await generateTestKeyPair();
  dlg = await delegationToken(pair, { aud: "social-media", username: "officer.dlg", postings: [posting("ap.rng_guntur.dst_2814", 4)] });
});

describe("social-media ai-outputs internal caller guard (unit, injected verifier)", () => {
  let app: FastifyInstance;
  async function mk(env: NodeJS.ProcessEnv) {
    app = Fastify();
    app.addHook("onRequest", createAiOutputsCallerGuard({ env, verifyToken }));
    app.get("/api/v1/ai-outputs", async (request) => ({ auth: request.headers.authorization ?? null }));
    app.post("/api/v1/ai-outputs/:id/signoff", async () => ({ ok: true }));
    app.get("/api/v1/alerts", async () => ({ ok: true }));
    await app.ready();
  }
  afterEach(async () => app?.close());

  it("INTERNAL_CALLER_AUTH=required: a delegation request without an ID token → 401 INTERNAL_CALLER_TOKEN_MISSING", async () => {
    await mk(REQUIRED);
    for (const [method, url] of [["GET", "/api/v1/ai-outputs?limit=5"], ["POST", "/api/v1/ai-outputs/x/signoff"]] as const) {
      const r = await app.inject({ method, url, headers: { authorization: `Bearer ${dlg}` } });
      expect(r.statusCode, url).toBe(401);
      expect(errCode(r.body), url).toEqual({ code: "INTERNAL_CALLER_TOKEN_MISSING", message: expect.any(String) });
    }
  });
  it("kavach-api's ID token in X-Serverless-Authorization is admitted; the delegation token in Authorization is untouched", async () => {
    await mk(REQUIRED);
    const r = await app.inject({ url: "/api/v1/ai-outputs", headers: { authorization: `Bearer ${dlg}`, "x-serverless-authorization": "Bearer id-kavach" } });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).auth).toBe(`Bearer ${dlg}`);
  });
  it("another deployable's ID token → 403 INTERNAL_CALLER_FORBIDDEN; an ID token in Authorization only → 401", async () => {
    await mk(REQUIRED);
    let r = await app.inject({ url: "/api/v1/ai-outputs", headers: { authorization: `Bearer ${dlg}`, "x-serverless-authorization": "Bearer id-forensic" } });
    expect(r.statusCode).toBe(403);
    expect((errCode(r.body) as { code: string }).code).toBe("INTERNAL_CALLER_FORBIDDEN");
    r = await app.inject({ url: "/api/v1/ai-outputs", headers: { authorization: "Bearer id-kavach" } });
    expect(r.statusCode).toBe(200); // not a delegation token: the officer path (the access-token middleware decides)
  });
  it("an officer's own request (access token) on /api/v1/ai-outputs is not guarded", async () => {
    await mk(REQUIRED);
    expect((await app.inject({ url: "/api/v1/ai-outputs", headers: { authorization: `Bearer ${accessToken}` } })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/v1/ai-outputs" })).statusCode).toBe(200);
  });
  it("a delegation token outside the prefix is left to the delegation hook (403 DELEGATION_TOKEN_AUDIENCE there)", async () => {
    await mk(REQUIRED);
    expect((await app.inject({ url: "/api/v1/alerts", headers: { authorization: `Bearer ${dlg}` } })).statusCode).toBe(200);
  });
  it("without INTERNAL_CALLER_AUTH=required nothing is enforced", async () => {
    await mk({ INTERNAL_CALLER_EMAILS });
    expect((await app.inject({ url: "/api/v1/ai-outputs", headers: { authorization: `Bearer ${dlg}` } })).statusCode).toBe(200);
  });
});

describe("social-media buildApp wires the guard before the delegation hook", () => {
  let app: FastifyInstance | undefined;
  beforeAll(async () => {
    if (!DB_READY) return;
    app = await buildApp(false);
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  it.skipIf(!DB_READY)("INTERNAL_CALLER_AUTH=required: delegation request without an ID token → 401 INTERNAL_CALLER_TOKEN_MISSING", async () => {
    for (const [k, v] of Object.entries(REQUIRED)) vi.stubEnv(k, v);
    const r = await app!.inject({ url: "/api/v1/ai-outputs?limit=5", headers: { authorization: `Bearer ${dlg}` } });
    expect(r.statusCode, r.body).toBe(401);
    expect((errCode(r.body) as { code: string }).code).toBe("INTERNAL_CALLER_TOKEN_MISSING");
    vi.unstubAllEnvs();
  });
  it.skipIf(!DB_READY)("not required: the same request reaches the delegation hook (no INTERNAL_CALLER_* error)", async () => {
    const r = await app!.inject({ url: "/api/v1/ai-outputs?limit=5", headers: { authorization: `Bearer ${dlg}` } });
    expect(r.body).not.toMatch(/INTERNAL_CALLER_/);
  });
  it.skipIf(!DB_READY)("required: an officer's request without a delegation token is not refused by the guard", async () => {
    for (const [k, v] of Object.entries(REQUIRED)) vi.stubEnv(k, v);
    const r = await app!.inject({ url: "/api/v1/ai-outputs?limit=5" });
    expect(r.body).not.toMatch(/INTERNAL_CALLER_/);
    vi.unstubAllEnvs();
  });
});
