// LLD FR-009 tests TC-009-05..09 (INT-CCTNS-CONNECTOR auth + error mapping) with a mocked fetchImpl.
import { describe, expect, it } from "vitest";
import { CctnsConnector, CctnsHttpError, CCTNS_PERSON_IDENTIFIERS_SCOPE, CCTNS_SCOPES } from "../connectors/cctns-connector";
import page1 from "./fixtures/cctns/changes-page-1.json";

const SECRET = "test-secret-0123456789abcdef0123456789";
type Call = { url: string; init: RequestInit };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function mock(responder: (url: string, init: RequestInit, n: { token: number; api: number }) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const n = { token: 0, api: 0 };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith("/oauth/token")) n.token++;
    else n.api++;
    return responder(url, init, n);
  }) as unknown as typeof fetch;
  return { calls, n, fetchImpl };
}

const tokenOk = (expires = 900) => json(200, { access_token: `tok-${Math.random()}`, token_type: "Bearer", expires_in: expires, scope: "cctns.changes.read cctns.fir.read" });

function connector(fetchImpl: typeof fetch, now?: () => number) {
  return new CctnsConnector({ baseUrl: "http://sim.test/cctns/v1", clientId: "kavach-connector", clientSecret: SECRET, mode: "simulator", fetchImpl, now });
}

async function caught(p: Promise<unknown>): Promise<CctnsHttpError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(CctnsHttpError);
    return e as CctnsHttpError;
  }
  throw new Error("expected a CctnsHttpError");
}

describe("CctnsConnector token handling", () => {
  it("TC-009-05: token cached and reused; Basic header and form body per contract", async () => {
    const m = mock((url) => (url.endsWith("/oauth/token") ? tokenOk(900) : json(200, page1)));
    const c = connector(m.fetchImpl);
    await c.listChanges(0n);
    await c.listChanges(3n);
    const tokenCalls = m.calls.filter((x) => x.url.endsWith("/oauth/token"));
    expect(tokenCalls).toHaveLength(1);
    const h = tokenCalls[0].init.headers as Record<string, string>;
    expect(h.Authorization).toBe("Basic " + Buffer.from(`kavach-connector:${SECRET}`).toString("base64"));
    expect(h["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(tokenCalls[0].init.body).toBe("grant_type=client_credentials&scope=cctns.changes.read%20cctns.fir.read");
    const api = m.calls.filter((x) => !x.url.endsWith("/oauth/token"));
    expect(api.map((x) => x.url)).toEqual(["http://sim.test/cctns/v1/changes?after=0&limit=500", "http://sim.test/cctns/v1/changes?after=3&limit=500"]);
    expect((api[0].init.headers as Record<string, string>).Authorization).toMatch(/^Bearer tok-/);
  });

  it("D-P5-2: the scopes option replaces the requested scopes; default stays CCTNS_SCOPES", async () => {
    const m = mock((url) => (url.endsWith("/oauth/token") ? tokenOk(900) : json(200, page1)));
    const c = new CctnsConnector({
      baseUrl: "http://sim.test/cctns/v1", clientId: "case-fir", clientSecret: SECRET, mode: "simulator", fetchImpl: m.fetchImpl,
      scopes: `${CCTNS_SCOPES} ${CCTNS_PERSON_IDENTIFIERS_SCOPE}`,
    });
    await c.listChanges(0n);
    expect(m.calls[0].init.body).toBe("grant_type=client_credentials&scope=cctns.changes.read%20cctns.fir.read%20cctns.person.identifiers.read");
    const d = mock((url) => (url.endsWith("/oauth/token") ? tokenOk(900) : json(200, page1)));
    await connector(d.fetchImpl).listChanges(0n);
    expect(d.calls[0].init.body).toBe(`grant_type=client_credentials&scope=${encodeURIComponent(CCTNS_SCOPES)}`);
  });

  it("TC-009-05: concurrent callers share one in-flight token request (single-flight)", async () => {
    const m = mock((url) => (url.endsWith("/oauth/token") ? new Promise<Response>((r) => setTimeout(() => r(tokenOk()), 20)) : json(200, page1)));
    const c = connector(m.fetchImpl);
    await Promise.all([c.listChanges(0n), c.listChanges(0n), c.getFir(1).catch(() => undefined)]);
    expect(m.n.token).toBe(1);
  });

  it("TC-009-06: token refreshed 30 s before expiry", async () => {
    let t = 1_000_000;
    const m = mock((url) => (url.endsWith("/oauth/token") ? tokenOk(60) : json(200, page1)));
    const c = connector(m.fetchImpl, () => t);
    await c.listChanges(0n);
    t += 29_000;
    await c.listChanges(0n);
    expect(m.n.token).toBe(1);
    t += 2_000; // +31 s: inside the 30 s margin of a 60 s token
    await c.listChanges(0n);
    expect(m.n.token).toBe(2);
  });

  it("TC-009-07: 401 CCTNS_TOKEN_INVALID → one refresh and repeat (T-CC-10); a second consecutive 401 throws", async () => {
    const m = mock((url, _i, n) => {
      if (url.endsWith("/oauth/token")) return tokenOk();
      return n.api === 1 ? json(401, { error: "CCTNS_TOKEN_INVALID", message: "x" }) : json(200, page1);
    });
    const c = connector(m.fetchImpl);
    const page = await c.listChanges(0n);
    expect(page.next_after).toBe(3);
    expect(m.n.token).toBe(2);
    expect(m.n.api).toBe(2);

    const m2 = mock((url) => (url.endsWith("/oauth/token") ? tokenOk() : json(401, { error: "CCTNS_TOKEN_INVALID", message: "x" })));
    const e = await caught(connector(m2.fetchImpl).listChanges(0n));
    expect([e.status, e.code]).toEqual([401, "CCTNS_TOKEN_INVALID"]);
    expect(m2.n.token).toBe(2);
    expect(m2.n.api).toBe(2);

    const m3 = mock((url) => (url.endsWith("/oauth/token") ? tokenOk() : json(401, { error: "CCTNS_AUTH_REQUIRED", message: "x" })));
    const e3 = await caught(connector(m3.fetchImpl).listChanges(0n));
    expect([e3.status, e3.code]).toEqual([401, "CCTNS_AUTH_REQUIRED"]);
  });
});

describe("CctnsConnector HTTP error mapping (LLD §4.2 table)", () => {
  const cases: Array<[number, Record<string, unknown>, Record<string, string>, number, string, number | undefined]> = [
    [400, { error: "CCTNS_CURSOR_INVALID" }, {}, 400, "CCTNS_CURSOR_INVALID", undefined],
    [400, { error: "VALIDATION_ERROR" }, {}, 400, "VALIDATION_ERROR", undefined],
    [403, { error: "CCTNS_SCOPE_INSUFFICIENT" }, {}, 403, "CCTNS_SCOPE_INSUFFICIENT", undefined],
    [404, { error: "CCTNS_NOT_FOUND" }, {}, 404, "CCTNS_NOT_FOUND", undefined],
    [429, { error: "RATE_LIMITED" }, { "Retry-After": "2" }, 429, "RATE_LIMITED", 2],
    [500, { error: "INTERNAL_ERROR" }, {}, 500, "INTERNAL_ERROR", undefined],
    [503, { error: "CCTNS_UNAVAILABLE" }, { "Retry-After": "5" }, 503, "CCTNS_UNAVAILABLE", 5],
    [500, { error: "SOMETHING_ELSE" }, {}, 500, "INTERNAL_ERROR", undefined],
  ];
  it.each(cases)("TC-009-08: HTTP %i %o → CctnsHttpError(status, code, retryAfterS)", async (status, body, headers, eStatus, eCode, ra) => {
    const m = mock((url) => (url.endsWith("/oauth/token") ? tokenOk() : json(status, { ...body, message: "raw body text must not leak" }, headers)));
    const e = await caught(connector(m.fetchImpl).getFir(42));
    expect(e.status).toBe(eStatus);
    expect(e.code).toBe(eCode);
    expect(e.retryAfterS).toBe(ra);
    expect(e.message).not.toContain("raw body text");
    expect(e.retryable).toBe(status !== 404);
  });

  it("TC-009-08: abort / timeout and network errors → (0, CCTNS_UNAVAILABLE)", async () => {
    const aborting = mock(() => {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    });
    const e = await caught(connector(aborting.fetchImpl).listChanges(0n));
    expect([e.status, e.code, e.message]).toEqual([0, "CCTNS_UNAVAILABLE", "timeout"]);
    const net = mock(() => {
      throw new TypeError("fetch failed");
    });
    const e2 = await caught(connector(net.fetchImpl).listChanges(0n));
    expect([e2.status, e2.code, e2.message]).toEqual([0, "CCTNS_UNAVAILABLE", "network"]);
    // a real AbortSignal.timeout through a hanging server
    const hang = mock((_u, init) => new Promise<Response>((_r, rej) => init.signal?.addEventListener("abort", () => rej(Object.assign(new Error("t"), { name: "TimeoutError" })))));
    const slow = new CctnsConnector({ baseUrl: "http://sim.test/cctns/v1", clientId: "kavach-connector", clientSecret: SECRET, mode: "simulator", fetchImpl: hang.fetchImpl, requestTimeoutMs: 50 });
    const e3 = await caught(slow.listChanges(0n));
    expect([e3.status, e3.code]).toEqual([0, "CCTNS_UNAVAILABLE"]);
  });

  it("TC-009-09: OAuth errors from the token endpoint", async () => {
    const a = mock(() => json(401, { error: "invalid_client" }));
    const e = await caught(connector(a.fetchImpl).listChanges(0n));
    expect([e.status, e.code]).toEqual([401, "invalid_client"]);
    const b = mock(() => json(400, { error: "invalid_scope" }));
    const e2 = await caught(connector(b.fetchImpl).listChanges(0n));
    expect([e2.status, e2.code]).toEqual([400, "invalid_scope"]);
    const c = mock(() => json(503, { error: "CCTNS_UNAVAILABLE" }, { "Retry-After": "3" }));
    const e3 = await caught(connector(c.fetchImpl).listChanges(0n));
    expect([e3.status, e3.code, e3.retryAfterS]).toEqual([503, "CCTNS_UNAVAILABLE", 3]);
    expect(await connector(a.fetchImpl).healthCheck()).toBe(false);
    const ok = mock(() => tokenOk());
    expect(await connector(ok.fetchImpl).healthCheck()).toBe(true);
  });

  it("fetch(cursor) is the ExternalConnector view of one page (nextCursor = next_after)", async () => {
    const m = mock((url) => (url.endsWith("/oauth/token") ? tokenOk() : json(200, page1)));
    const r = await connector(m.fetchImpl).fetch("0");
    expect(r.nextCursor).toBe("3");
    expect(r.hasMore).toBe(true);
    expect(r.items.map((i) => i.externalId)).toEqual(["1", "2", "3"]);
    expect(r.items[0].source).toBe("cctns-changes");
  });
});
