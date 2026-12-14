// ADR-006 D-P7-5 (p7-contract.md section 5): kavach-api's calls to DOPAMS_API_URL / FORENSIC_API_URL /
// SOCIAL_MEDIA_API_URL (delegated commands), PLATFORM_API_URL (identity) and ANALYTICS_URL (intra-domain) carry
// `X-Serverless-Authorization: Bearer <Google ID token>` for the target's origin when INTERNAL_CALLER_AUTH=required, and
// nothing extra otherwise. Authorization (on-behalf-of token / Basic credential / analytics service token) is untouched.
// No network: the ID token provider is a double and fetch is a stub.
import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { createInternalFetch } from "../auth/internal-fetch";
import { createDelegationClient, type DelegationClient } from "../signoff/delegation-client";
import { createFederation } from "../signoff/federation";
import { createAnalyticsClient } from "../analytics/client";

const REQUIRED = { INTERNAL_CALLER_AUTH: "required" };
const idTokenProvider = vi.fn(async (audience: string) => `idtok:${audience}`);

type Seen = { url: string; headers: Headers };
function stubFetch(respond: (url: string) => { status?: number; body: unknown }) {
  const seen: Seen[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: new Headers(init?.headers) });
    const r = respond(url);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, seen };
}
const log = { warn: () => undefined, info: () => undefined };
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const subjectToken = () => `${b64({ alg: "EdDSA", typ: "dlg+jwt" })}.${b64({ jti: "j-1", exp: Math.floor(Date.now() / 1000) + 300 })}.sig`;

describe("createInternalFetch", () => {
  it("INTERNAL_CALLER_AUTH=required: adds X-Serverless-Authorization for the target origin, keeps Authorization", async () => {
    idTokenProvider.mockClear();
    const { fetchImpl, seen } = stubFetch(() => ({ body: {} }));
    const f = createInternalFetch({ env: REQUIRED, idTokenProvider, fetchImpl });
    await f("https://dopams-api-abc.a.run.app/api/v1/ai-outputs?limit=5", { headers: { authorization: "Bearer user-dlg" } });
    expect(idTokenProvider).toHaveBeenCalledWith("https://dopams-api-abc.a.run.app");
    expect(seen[0].headers.get("x-serverless-authorization")).toBe("Bearer idtok:https://dopams-api-abc.a.run.app");
    expect(seen[0].headers.get("authorization")).toBe("Bearer user-dlg");
  });
  it("not required: no ID token is minted and the request is passed through unchanged", async () => {
    idTokenProvider.mockClear();
    const { fetchImpl, seen } = stubFetch(() => ({ body: {} }));
    const init = { headers: { authorization: "Bearer x" } };
    await createInternalFetch({ env: {}, idTokenProvider, fetchImpl })("http://dopams-api:3001/x", init);
    expect(idTokenProvider).not.toHaveBeenCalled();
    expect(seen[0].headers.has("x-serverless-authorization")).toBe(false);
    expect((fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][1]).toBe(init);
  });
  it("a token that cannot be minted rejects the call (callers map it to *_UNAVAILABLE)", async () => {
    const { fetchImpl } = stubFetch(() => ({ body: {} }));
    const f = createInternalFetch({ env: REQUIRED, idTokenProvider: async () => { throw new Error("metadata server unavailable"); }, fetchImpl });
    await expect(f("https://a.test/x")).rejects.toThrow(/metadata/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("kavach clients send the ID token in X-Serverless-Authorization", () => {
  it("delegation client → PLATFORM_API_URL (Basic credential stays in Authorization)", async () => {
    const { fetchImpl, seen } = stubFetch(() => ({ body: { token: "app-token", expiresIn: 300 } }));
    const client = createDelegationClient(
      { platformApiUrl: "https://platform-api-xyz.a.run.app", clientId: "kavach-api", clientSecret: "test-only-secret" },
      log,
      { fetch: fetchImpl, idTokenProvider, env: REQUIRED },
    );
    expect(await client.getAppToken({ username: "officer", kavachDelegationToken: subjectToken() }, "dopams")).toBe("app-token");
    expect(seen[0].url).toBe("https://platform-api-xyz.a.run.app/api/v1/platform/delegation-tokens");
    expect(seen[0].headers.get("x-serverless-authorization")).toBe("Bearer idtok:https://platform-api-xyz.a.run.app");
    expect(seen[0].headers.get("authorization")).toMatch(/^Basic /);
  });

  it("delegation client: ID token mint failure → DelegationUnavailable (no exchange call)", async () => {
    const { fetchImpl, seen } = stubFetch(() => ({ body: { token: "app-token", expiresIn: 300 } }));
    const client = createDelegationClient(
      { platformApiUrl: "https://platform-api-xyz.a.run.app", clientId: "kavach-api", clientSecret: "test-only-secret" },
      log,
      { fetch: fetchImpl, idTokenProvider: async () => { throw new Error("no metadata"); }, env: REQUIRED },
    );
    await expect(client.getAppToken({ username: "officer", kavachDelegationToken: subjectToken() }, "dopams")).rejects.toMatchObject({ code: "DELEGATION_UNAVAILABLE" });
    expect(seen).toHaveLength(0);
  });

  it("federation → DOPAMS_API_URL / FORENSIC_API_URL / SOCIAL_MEDIA_API_URL (on-behalf-of token stays in Authorization)", async () => {
    const { fetchImpl, seen } = stubFetch(() => ({ body: { items: [], nextCursor: null } }));
    const delegation: DelegationClient = { getAppToken: async (_s, aud) => `dlg-${aud}`, forget: () => undefined, mintCount: () => 0 };
    const fed = createFederation({
      kavachPool: {} as Pool,
      delegation,
      appUrls: { dopams: "https://dopams-api.test", forensic: "https://forensic-api.test", "social-media": "https://social-media-api.test" },
      fetch: fetchImpl,
      idTokenProvider,
      env: REQUIRED,
      log,
    });
    const ctx = { principal: { username: "officer", scopePaths: ["ap"], postings: [] } as never, session: { username: "officer", kavachDelegationToken: "t" }, requestId: "req-1" };
    for (const app of ["dopams", "forensic", "social-media"] as const) {
      const r = await fed.listSource(app, ctx, { limit: 5, cursor: null });
      expect(r.ok, app).toBe(true);
    }
    expect(seen.map((s) => s.headers.get("x-serverless-authorization"))).toEqual([
      "Bearer idtok:https://dopams-api.test",
      "Bearer idtok:https://forensic-api.test",
      "Bearer idtok:https://social-media-api.test",
    ]);
    expect(seen.map((s) => s.headers.get("authorization"))).toEqual(["Bearer dlg-dopams", "Bearer dlg-forensic", "Bearer dlg-social-media"]);
  });

  it("federation without INTERNAL_CALLER_AUTH=required sends no X-Serverless-Authorization", async () => {
    const { fetchImpl, seen } = stubFetch(() => ({ body: { items: [], nextCursor: null } }));
    const delegation: DelegationClient = { getAppToken: async () => "dlg", forget: () => undefined, mintCount: () => 0 };
    const fed = createFederation({ kavachPool: {} as Pool, delegation, appUrls: { dopams: "http://dopams-api:3001" }, fetch: fetchImpl, idTokenProvider, env: {}, log });
    await fed.listSource("dopams", { principal: {} as never, session: { username: "o", kavachDelegationToken: "t" }, requestId: "r" }, { limit: 1, cursor: null });
    expect(seen[0].headers.has("x-serverless-authorization")).toBe(false);
  });

  it("analytics client → ANALYTICS_URL (service token stays in Authorization)", async () => {
    const { fetchImpl, seen } = stubFetch(() => ({ body: { status: "ok" } }));
    const client = createAnalyticsClient({
      baseUrl: "https://kavach-analytics.test/",
      serviceToken: "s".repeat(40),
      fetchImpl,
      idTokenProvider,
      env: REQUIRED,
    });
    expect(await client.health()).toBe(true);
    expect(seen[0].headers.get("x-serverless-authorization")).toBe("Bearer idtok:https://kavach-analytics.test");
    expect(seen[0].headers.get("authorization")).toBe(`Bearer ${"s".repeat(40)}`);
  });
});
