// ADR-006 P1-07 (D-P1-3): the app signs in only through the platform. 401 TOKEN_MISSING -> platform-web
// /login?return_to=<current url>; 401 TOKEN_EXPIRED -> one POST /api/v1/platform/auth/token {audience}, one retry;
// a second expiry -> platform sign-in.
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLATFORM_AUDIENCE, appFetch, isAppApi, platformSession, stepUpLaunchUrl } from "../platformAuth";
import { apiBaseUrl } from "../types";

describe("forensic-ui report-publish step-up", () => {
  it("goes to the platform step-up launch (TOTP re-verification on the platform, no launch token)", () => {
    expect(stepUpLaunchUrl()).toBe(`${platformSession.platformWebUrl}/domains/forensic?stepup=report_publish`);
  });
});

const AUDIENCE = "forensic";
const HERE = "https://police.example.org/forensic/#/reports/42";
const API = "/api/forensic/v1/cases";
const TOKEN_URL = `${platformSession.platformApiUrl}/api/v1/platform/auth/token`;

describe("forensic-ui under the one-URL edge (ADR-006 D-P2-5)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("talks to platform-web and platform-api on its own origin and to its API under /api/forensic", () => {
    expect(platformSession.platformWebUrl).toBe("");
    expect(platformSession.platformApiUrl).toBe("");
    expect(apiBaseUrl).toBe("/api/forensic");
  });

  it("isAppApi matches only same-origin paths under /api/forensic/", () => {
    vi.stubGlobal("window", { location: { href: HERE, origin: "https://police.example.org" } });
    expect(isAppApi(new URL("https://police.example.org/api/forensic/v1/cases"))).toBe(true);
    expect(isAppApi(new URL("https://police.example.org/api/dopams/v1/cases"))).toBe(false);
    expect(isAppApi(new URL("https://police.example.org/api/forensicx/v1/cases"))).toBe(false);
    expect(isAppApi(new URL("https://police.example.org/api/v1/platform/auth/token"))).toBe(false);
    expect(isAppApi(new URL("https://police.example.org/forensic/assets/index.js"))).toBe(false);
    expect(isAppApi(new URL("https://elsewhere.example.org/api/forensic/v1/cases"))).toBe(false);
  });
});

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
  const doFetch = appFetch({ fetchImpl: fetchImpl as unknown as typeof fetch, navigate, currentUrl: () => HERE });
  return { fetchImpl, navigate, doFetch };
}

function expectedLogin(): string {
  const url = new URL(`${platformSession.platformWebUrl}/login`, HERE);
  expect(url.pathname).toBe("/login");
  return url.toString();
}

describe("forensic-ui platform sign-in", () => {
  it("uses its own audience", () => {
    expect(PLATFORM_AUDIENCE).toBe(AUDIENCE);
  });

  it("401 TOKEN_MISSING navigates to platform-web /login with return_to = the current url", async () => {
    const { doFetch, navigate, fetchImpl } = harness([unauthorized("TOKEN_MISSING")]);
    const res = await doFetch(API, { credentials: "include" });
    expect(res.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
    const target = new URL(navigate.mock.calls[0][0] as string, HERE);
    expect(`${target.origin}${target.pathname}`).toBe(expectedLogin());
    expect(target.searchParams.get("return_to")).toBe(HERE);
    expect(target.searchParams.get("audience")).toBe(AUDIENCE);
  });

  it("401 TOKEN_EXPIRED triggers exactly one refresh and one retry", async () => {
    const { doFetch, navigate, fetchImpl } = harness([unauthorized("TOKEN_EXPIRED"), ok({ audience: AUDIENCE }), ok({ rows: [] })]);
    const res = await doFetch(API, { credentials: "include" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rows: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const [first, refresh, retry] = fetchImpl.mock.calls;
    expect(first[0]).toBe(API);
    expect(refresh[0]).toBe(TOKEN_URL);
    expect(refresh[1]?.method).toBe("POST");
    expect(refresh[1]?.credentials).toBe("include");
    expect(JSON.parse(String(refresh[1]?.body))).toEqual({ audience: AUDIENCE });
    expect(retry[0]).toBe(API);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a second TOKEN_EXPIRED after the refresh redirects (no second refresh)", async () => {
    const { doFetch, navigate, fetchImpl } = harness([unauthorized("TOKEN_EXPIRED"), ok(), unauthorized("TOKEN_EXPIRED")]);
    const res = await doFetch(API);
    expect(res.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls.filter((c) => c[0] === TOKEN_URL)).toHaveLength(1);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(new URL(navigate.mock.calls[0][0] as string, HERE).searchParams.get("return_to")).toBe(HERE);
  });

  it("a refresh refused for lack of a platform session redirects; a not-entitled refusal does not loop", async () => {
    const signedOut = harness([unauthorized("TOKEN_EXPIRED"), new Response("{}", { status: 401 })]);
    await signedOut.doFetch(API);
    expect(signedOut.navigate).toHaveBeenCalledTimes(1);

    const notEntitled = harness([unauthorized("TOKEN_EXPIRED"), new Response('{"error":{"code":"AUDIENCE_NOT_ENTITLED"}}', { status: 403 })]);
    const res = await notEntitled.doFetch(API);
    expect(res.status).toBe(401);
    expect(notEntitled.navigate).not.toHaveBeenCalled();
    expect(notEntitled.fetchImpl).toHaveBeenCalledTimes(2);
  });
});
