import { afterEach, describe, expect, it, vi } from "vitest";
import { newTraceparent, withTraceparent } from "../traceparent";
import { createPlatformFetch, platformLogout, refreshAccessToken } from "../platform-session";

const FORMAT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;

describe("newTraceparent (D-P7-3)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns 00-<32 lowercase hex>-<16 lowercase hex>-01 with non-zero ids", () => {
    for (let i = 0; i < 500; i++) {
      const m = FORMAT.exec(newTraceparent());
      expect(m).not.toBeNull();
      expect(m![1]).not.toMatch(/^0+$/);
      expect(m![2]).not.toMatch(/^0+$/);
    }
  });

  it("is fresh on every call", () => {
    const seen = new Set(Array.from({ length: 1000 }, () => newTraceparent()));
    expect(seen.size).toBe(1000);
  });

  it("uses crypto.getRandomValues and never returns an all-zero id", () => {
    let calls = 0;
    const spy = vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(<T extends ArrayBufferView | null>(buf: T): T => {
      calls++;
      const bytes = buf as unknown as Uint8Array;
      // first draw of each id is all zero, the second is 0x01..
      bytes.fill(calls % 2 === 1 ? 0 : 1);
      return buf;
    });
    expect(newTraceparent()).toBe(`00-${"01".repeat(16)}-${"01".repeat(8)}-01`);
    expect(spy).toHaveBeenCalledTimes(4);
  });
});

describe("withTraceparent", () => {
  it("adds a fresh traceparent and keeps the caller's headers", () => {
    const init = withTraceparent("/api/x", { method: "POST", headers: { accept: "application/json", authorization: "Bearer t" } });
    const h = new Headers(init.headers);
    expect(h.get("traceparent")).toMatch(FORMAT);
    expect(h.get("accept")).toBe("application/json");
    expect(h.get("authorization")).toBe("Bearer t");
    expect(init.method).toBe("POST");
  });

  it("leaves a caller-supplied traceparent alone (init or Request)", () => {
    const tp = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    expect(new Headers(withTraceparent("/api/x", { headers: { traceparent: tp } }).headers).get("traceparent")).toBe(tp);
    const req = new Request("http://localhost/api/x", { headers: { traceparent: tp } });
    expect(new Headers(withTraceparent(req).headers ?? req.headers).get("traceparent")).toBe(tp);
  });

  it("keeps a Request's own headers when adding one", () => {
    const req = new Request("http://localhost/api/x", { headers: { "x-app": "1" } });
    const h = new Headers(withTraceparent(req).headers);
    expect(h.get("x-app")).toBe("1");
    expect(h.get("traceparent")).toMatch(FORMAT);
  });
});

describe("platform-session sends traceparent", () => {
  const ok = () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  const expired = () =>
    new Response(JSON.stringify({ error: { code: "TOKEN_EXPIRED" } }), { status: 401, headers: { "content-type": "application/json" } });
  const tpOf = (init?: RequestInit) => new Headers(init?.headers).get("traceparent");
  const cfg = (fetchImpl: typeof fetch) => ({ audience: "dopams", platformWebUrl: "", platformApiUrl: "", fetchImpl, navigate: () => {}, currentUrl: () => "http://localhost/" });

  it("the authenticated fetch sets a fresh traceparent per call when the caller did not", async () => {
    const fetchImpl = vi.fn(async (_i: RequestInfo | URL, _init?: RequestInit) => ok());
    const doFetch = createPlatformFetch(cfg(fetchImpl));
    await doFetch("/api/dopams/v1/a", { headers: { accept: "application/json" } });
    await doFetch("/api/dopams/v1/b");
    const [a, b] = fetchImpl.mock.calls.map((c) => tpOf(c[1]));
    expect(a).toMatch(FORMAT);
    expect(b).toMatch(FORMAT);
    expect(a).not.toBe(b);
    expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get("accept")).toBe("application/json");
  });

  it("keeps the caller's traceparent, and the retry after a refresh reuses the action's traceparent", async () => {
    const tp = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const keep = vi.fn(async (_i: RequestInfo | URL, _init?: RequestInit) => ok());
    await createPlatformFetch(cfg(keep))("/api/dopams/v1/a", { headers: { traceparent: tp } });
    expect(tpOf(keep.mock.calls[0][1])).toBe(tp);

    const queue = [expired(), ok(), ok()];
    const retry = vi.fn(async (_i: RequestInfo | URL, _init?: RequestInit) => queue.shift()!);
    await createPlatformFetch(cfg(retry))("/api/dopams/v1/a");
    const [first, refresh, again] = retry.mock.calls.map((c) => tpOf(c[1]));
    expect(first).toMatch(FORMAT);
    expect(again).toBe(first);
    expect(refresh).toMatch(FORMAT);
  });

  it("refresh and logout send a traceparent", async () => {
    const fetchImpl = vi.fn(async (_i: RequestInfo | URL, _init?: RequestInit) => ok());
    await refreshAccessToken(cfg(fetchImpl));
    await platformLogout(cfg(fetchImpl));
    expect(fetchImpl.mock.calls.map((c) => tpOf(c[1]))).toEqual([expect.stringMatching(FORMAT), expect.stringMatching(FORMAT)]);
  });
});
