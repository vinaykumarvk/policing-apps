// ADR-006 P1-07 (D-P1-3): kavach-ui signs in only through the platform (same origin). 401 TOKEN_MISSING -> /login
// ?return_to=<current url>; 401 TOKEN_EXPIRED -> one POST /api/v1/platform/auth/token {audience: "kavach"}, one retry;
// a second expiry -> platform sign-in. Logout is the platform logout.
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLATFORM_AUDIENCE, kavachFetch, platformSession } from "../auth/session";

const HERE = "https://police.example.org/kavach/#/alerts";
const API = "/api/kavach/v1/alerts";
const TOKEN_URL = "/api/v1/platform/auth/token";

const unauthorized = (code: string) =>
  new Response(JSON.stringify({ error: { code, message: code } }), { status: 401, headers: { "content-type": "application/json" } });
const ok = (body: unknown = { ok: true }) => new Response(JSON.stringify(body), { status: 200 });

function harness(responses: Response[]) {
  const queue = [...responses];
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    const next = queue.shift();
    if (!next) throw new Error("unexpected fetch");
    return next;
  });
  const navigate = vi.fn();
  const doFetch = kavachFetch({ fetchImpl: fetchImpl as unknown as typeof fetch, navigate, currentUrl: () => HERE });
  return { fetchImpl, navigate, doFetch };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("kavach-ui platform sign-in", () => {
  it("is same-origin with the platform and uses audience kavach", () => {
    expect(PLATFORM_AUDIENCE).toBe("kavach");
    expect(platformSession.platformWebUrl).toBe("");
    expect(platformSession.platformApiUrl).toBe("");
  });

  it("401 TOKEN_MISSING navigates to /login with return_to = the current url", async () => {
    const { doFetch, navigate } = harness([unauthorized("TOKEN_MISSING")]);
    const res = await doFetch(API);
    expect(res.status).toBe(401);
    expect(navigate).toHaveBeenCalledTimes(1);
    const target = new URL(navigate.mock.calls[0][0] as string, "https://police.example.org");
    expect(target.pathname).toBe("/login");
    expect(target.searchParams.get("return_to")).toBe(HERE);
    expect(target.searchParams.get("audience")).toBe("kavach");
  });

  it("401 TOKEN_EXPIRED triggers exactly one refresh and one retry", async () => {
    const { doFetch, navigate, fetchImpl } = harness([unauthorized("TOKEN_EXPIRED"), ok({ audience: "kavach" }), ok({ alerts: [] })]);
    const res = await doFetch(API, { credentials: "same-origin" });
    expect(await res.json()).toEqual({ alerts: [] });
    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([API, TOKEN_URL, API]);
    const refresh = fetchImpl.mock.calls[1][1];
    expect(refresh?.method).toBe("POST");
    expect(refresh?.credentials).toBe("include");
    expect(JSON.parse(String(refresh?.body))).toEqual({ audience: "kavach" });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a second expiry after the refresh redirects without another refresh", async () => {
    const { doFetch, navigate, fetchImpl } = harness([unauthorized("TOKEN_EXPIRED"), ok(), unauthorized("TOKEN_EXPIRED")]);
    const res = await doFetch(API);
    expect(res.status).toBe(401);
    expect(fetchImpl.mock.calls.filter((c) => c[0] === TOKEN_URL)).toHaveLength(1);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(new URL(navigate.mock.calls[0][0] as string, "https://police.example.org").searchParams.get("return_to")).toBe(HERE);
  });

  it("signOut calls the platform logout, clears the offline cache and returns to the platform", async () => {
    const fetchMock = vi.fn(async () => ok());
    const assign = vi.fn();
    const store = new Map<string, string>([["kavach_cache:x", "1"], ["other", "2"]]);
    const sessionStorage = {
      removeItem: (k: string) => void store.delete(k),
    };
    Object.defineProperty(sessionStorage, "kavach_cache:x", { value: "1", enumerable: true });
    Object.defineProperty(sessionStorage, "other", { value: "2", enumerable: true });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { location: { assign, href: HERE }, sessionStorage });
    const { signOut } = await import("../auth/session");
    await signOut();
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/platform/auth/logout", expect.objectContaining({ method: "POST", credentials: "include" }));
    expect(store.has("kavach_cache:x")).toBe(false);
    expect(store.has("other")).toBe(true);
    expect(assign).toHaveBeenCalledWith("/");
  });
});
