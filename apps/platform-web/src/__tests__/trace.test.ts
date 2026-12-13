import { afterEach, describe, expect, it, vi } from "vitest";
import { installShellTraceparent, isShellApiRequest } from "../trace";

const FORMAT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;
const ORIGIN = "https://police.example.org";

describe("shell traceparent (D-P7-3)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.unstubAllGlobals();
  });

  it("selects same-origin /api/ requests only", () => {
    expect(isShellApiRequest(new URL(`${ORIGIN}/api/v1/platform/me`), ORIGIN)).toBe(true);
    expect(isShellApiRequest(new URL(`${ORIGIN}/api/entity-registry/v1/entities`), ORIGIN)).toBe(true);
    expect(isShellApiRequest(new URL(`${ORIGIN}/assets/app.js`), ORIGIN)).toBe(false);
    expect(isShellApiRequest(new URL("https://other.example.org/api/v1/platform/me"), ORIGIN)).toBe(false);
    expect(isShellApiRequest(new URL(`${ORIGIN}/api/x`), null)).toBe(false);
  });

  it("each shell API call carries a fresh traceparent; caller headers and values are kept", async () => {
    vi.stubGlobal("location", new URL(`${ORIGIN}/`));
    const seen = vi.fn(async (_i: RequestInfo | URL, _init?: RequestInit) => new Response("{}"));
    globalThis.fetch = seen as unknown as typeof fetch;
    const restore = installShellTraceparent();
    await fetch("/api/v1/platform/me", { credentials: "include", headers: { accept: "application/json" } });
    await fetch("/api/v1/platform/apps");
    const tp = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    await fetch("/api/v1/platform/me", { headers: { traceparent: tp } });
    await fetch("https://other.example.org/api/x");
    const headersOf = (n: number) => new Headers(seen.mock.calls[n][1]?.headers);
    expect(headersOf(0).get("traceparent")).toMatch(FORMAT);
    expect(headersOf(0).get("accept")).toBe("application/json");
    expect(seen.mock.calls[0][1]?.credentials).toBe("include");
    expect(headersOf(1).get("traceparent")).toMatch(FORMAT);
    expect(headersOf(1).get("traceparent")).not.toBe(headersOf(0).get("traceparent"));
    expect(headersOf(2).get("traceparent")).toBe(tp);
    expect(headersOf(3).get("traceparent")).toBeNull();
    restore();
    expect(globalThis.fetch).toBe(seen);
  });
});
