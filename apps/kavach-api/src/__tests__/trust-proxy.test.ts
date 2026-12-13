// AM-P12-TRUSTPROXY (P19; P11 L-4): kavach-api Fastify trustProxy from TRUST_PROXY. The per-IP limiter (the global
// limiter, RATE_LIMIT_MAX per window keyed by request.ip; ADR-006 P1-06 removed kavach's own sign-in route and its
// limiter) must bucket by the real client behind the proxy, and a client-supplied X-Forwarded-For from a host that is
// not the proxy must not be trusted. Since 1ddc2e4 a request with a verified platform token is bucketed per user
// (api-core rate-limit-scoping.test.ts); the per-IP bucket is the one unauthenticated requests use, so these requests
// carry no token and the route's own answer is 401.
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildKavachApp } from "../app";
import { loadConfig } from "../config";
import { testConfig, testJwks } from "./helpers";

const PROXY = "172.30.19.10";
const CLIENT_A = "203.0.113.7";
const CLIENT_B = "198.51.100.9";
const OUTSIDER = "192.0.2.50";

describe("config TRUST_PROXY (AM-P12-TRUSTPROXY)", () => {
  const base = { KAVACH_DATABASE_URL: "postgres://x@localhost/kavach", CCTNS_QUERY_DATABASE_URL: "postgres://q@localhost/cctns_sim" };
  it("unset -> false; list -> addresses", () => {
    expect(loadConfig(base).trustProxy).toBe(false);
    expect(loadConfig({ ...base, TRUST_PROXY: "172.30.19.10, 127.0.0.1" }).trustProxy).toEqual(["172.30.19.10", "127.0.0.1"]);
  });
  it("wildcards are FATAL, naming the variable", () => {
    for (const v of ["true", "*", "0.0.0.0/0", "proxy"]) expect(() => loadConfig({ ...base, TRUST_PROXY: v })).toThrow(/^FATAL: TRUST_PROXY /);
  });
});

describe("client address behind the proxy (AM-P12-TRUSTPROXY)", () => {
  // Since 1ddc2e4 the limiter keys a request with a verified platform token per user and every other request by
  // request.ip (api-core rateLimitKey, proven in rate-limit-scoping.test.ts); kavach answers 401 to tokenless requests
  // before any limiter counts them. What TRUST_PROXY still decides is request.ip: the real client behind the proxy,
  // never a client-supplied X-Forwarded-For from a host that is not the proxy. Observed on the limiter-exempt /health.
  let app: FastifyInstance | null = null;
  let seen: string[] = [];
  afterEach(async () => {
    if (app) await app.close();
    app = null;
  });
  const build = async (trustProxy: false | string[]) => {
    seen = [];
    app = await buildKavachApp(testConfig({ trustProxy }), {
      logger: false, rateLimitNamespace: randomBytes(8).toString("hex"),
      jwks: await testJwks(),
    });
    app.addHook("onRequest", async (request) => {
      seen.push(request.ip);
    });
  };
  async function ipOf(remoteAddress: string, xff?: string): Promise<string> {
    const res = await app!.inject({ method: "GET", url: "/health", remoteAddress, headers: xff ? { "x-forwarded-for": xff } : {} });
    expect(res.statusCode).toBe(200);
    return seen[seen.length - 1];
  }

  it("two real clients via the proxy are told apart; a spoofed XFF from a non-proxy host collapses to its socket address", async () => {
    await build([PROXY]);
    expect(await ipOf(PROXY, CLIENT_A)).toBe(CLIENT_A);
    expect(await ipOf(PROXY, CLIENT_B)).toBe(CLIENT_B);
    expect(await ipOf(PROXY, `${OUTSIDER}, ${CLIENT_A}`)).toBe(CLIENT_A); // only the proxy's own hop is trusted
    for (let i = 0; i < 5; i++) expect(await ipOf(OUTSIDER, `198.51.100.${100 + i}`)).toBe(OUTSIDER);
    expect(await ipOf(PROXY)).toBe(PROXY);
  });

  it("TRUST_PROXY unset: the header is ignored — every request from the proxy address is the proxy", async () => {
    await build(false);
    for (let i = 0; i < 5; i++) expect(await ipOf(PROXY, `203.0.113.${i + 1}`)).toBe(PROXY);
    expect(await ipOf(PROXY, CLIENT_B)).toBe(PROXY);
  });
});
