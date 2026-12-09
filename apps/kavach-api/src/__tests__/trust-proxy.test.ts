// AM-P12-TRUSTPROXY (P19; P11 L-4): kavach-api Fastify trustProxy from TRUST_PROXY. The per-IP limiter (the global
// limiter, RATE_LIMIT_MAX per window keyed by request.ip; ADR-006 P1-06 removed kavach's own sign-in route and its
// limiter) must bucket by the real client behind the proxy, and a client-supplied X-Forwarded-For from a host that is
// not the proxy must not be trusted.
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildKavachApp } from "../app";
import { loadConfig } from "../config";
import { accessCookie, GUNTUR, testConfig, testJwks } from "./helpers";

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

describe("per-IP limiter behind the proxy (AM-P12-TRUSTPROXY)", () => {
  let app: FastifyInstance | null = null;
  let cookie: string;
  const MAX = Number.parseInt(process.env.RATE_LIMIT_MAX || "100", 10);
  beforeAll(async () => {
    cookie = await accessCookie({ user_id: "sp_trust_proxy", roles: ["sp"], scopePaths: [GUNTUR] });
  });
  afterEach(async () => {
    if (app) await app.close();
    app = null;
  });
  const build = async (trustProxy: false | string[]) =>
    buildKavachApp(testConfig({ trustProxy }), {
      logger: false, rateLimitNamespace: randomBytes(8).toString("hex"),
      jwks: await testJwks(),
    });
  // LIMITED = the limiter's answer: HTTP 429 with Retry-After; anything else must be the route's own 200.
  async function hit(remoteAddress: string, xff?: string): Promise<"LIMITED" | "PASSED"> {
    const res = await app!.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      remoteAddress,
      headers: { cookie, ...(xff ? { "x-forwarded-for": xff } : {}) },
    });
    const limited = res.statusCode === 429;
    if (limited) expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    else expect(res.statusCode).toBe(200);
    return limited ? "LIMITED" : "PASSED";
  }

  it("two real clients via the proxy have separate buckets; a spoofed XFF from a non-proxy host collapses to its socket address", async () => {
    app = await build([PROXY]);
    const max = MAX;
    for (let i = 0; i < max; i++) expect(await hit(PROXY, CLIENT_A)).toBe("PASSED");
    expect(await hit(PROXY, CLIENT_A)).toBe("LIMITED"); // client A exhausted
    expect(await hit(PROXY, CLIENT_B)).toBe("PASSED"); // client B unaffected (not one shared proxy bucket)
    // outsider rotating spoofed X-Forwarded-For values: all counted against the outsider's own address
    for (let i = 0; i < max; i++) expect(await hit(OUTSIDER, `198.51.100.${100 + i}`)).toBe("PASSED");
    expect(await hit(OUTSIDER, "198.51.100.250")).toBe("LIMITED");
    // the outsider's spoofs never touched client B's bucket
    expect(await hit(PROXY, CLIENT_B)).toBe("PASSED");
  });

  it("TRUST_PROXY unset: the header is ignored — every request from the proxy address shares one bucket", async () => {
    app = await build(false);
    const max = MAX;
    for (let i = 0; i < max; i++) expect(await hit(PROXY, `203.0.113.${i + 1}`)).toBe("PASSED");
    expect(await hit(PROXY, CLIENT_B)).toBe("LIMITED");
  });
});
