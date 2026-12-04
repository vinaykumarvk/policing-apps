// AM-P12-TRUSTPROXY (P19; P11 L-4): kavach-api Fastify trustProxy from TRUST_PROXY. The per-IP sign-in limiter
// (POST /api/v1/auth/platform-sso, PLATFORM_SSO_RATE_LIMIT = 10/min keyed by request.ip) must bucket by the real client
// behind the proxy, and a client-supplied X-Forwarded-For from a host that is not the proxy must not be trusted.
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { PLATFORM_SSO_RATE_LIMIT } from "@puda/api-core";
import { buildKavachApp } from "../app";
import { loadConfig } from "../config";
import { createKavachSession } from "../auth/session";
import { testConfig } from "./helpers";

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

describe("per-IP platform-sso limiter behind the proxy (AM-P12-TRUSTPROXY)", () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    if (app) await app.close();
    app = null;
  });
  const build = (trustProxy: false | string[]) =>
    buildKavachApp(testConfig({ trustProxy }), {
      logger: false,
      jwks: null,
      session: createKavachSession({ secret: randomBytes(32), secureCookies: false }),
    });
  // LIMITED = the limiter's RATE_LIMITED answer. Observed in P19: on this route kavach-api currently sends that body with
  // HTTP 200 instead of 429 (reported to the phase; not part of AM-P12-TRUSTPROXY) — the bucket assertions below do not
  // depend on the status line.
  async function hit(remoteAddress: string, xff?: string): Promise<"LIMITED" | "PASSED"> {
    const res = await app!.inject({
      method: "POST",
      url: "/api/v1/auth/platform-sso",
      remoteAddress,
      headers: xff ? { "x-forwarded-for": xff } : {},
      payload: {},
    });
    return (res.json() as { error?: string }).error === "RATE_LIMITED" ? "LIMITED" : "PASSED";
  }

  it("two real clients via the proxy have separate buckets; a spoofed XFF from a non-proxy host collapses to its socket address", async () => {
    app = await build([PROXY]);
    const max = PLATFORM_SSO_RATE_LIMIT.max;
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
    const max = PLATFORM_SSO_RATE_LIMIT.max;
    for (let i = 0; i < max; i++) expect(await hit(PROXY, `203.0.113.${i + 1}`)).toBe("PASSED");
    expect(await hit(PROXY, CLIENT_B)).toBe("LIMITED");
  });
});
