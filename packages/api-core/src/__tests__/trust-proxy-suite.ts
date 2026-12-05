// AM-P12-TRUSTPROXY (P19) — shared behaviour suite for the domain APIs (dopams, forensic, social-media).
// The app is built with TRUST_PROXY set / unset and probed through the public GET /health route. request.ip is observed
// through the per-IP rate-limit bucket (@fastify/rate-limit keys by request.ip, the same key the per-IP login limiter
// uses and the IP the audit logger records): x-ratelimit-remaining drops only for the bucket of the resolved client.
// No database is needed (the probe never reaches a handler that queries).
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

export interface TrustProxySuiteOpts {
  appId: string;
  buildApp: (logger?: boolean) => Promise<FastifyInstance>;
}

const PROXY = "10.9.8.7"; // the reverse proxy's address (TRUST_PROXY)
const CLIENT_A = "203.0.113.7";
const CLIENT_B = "198.51.100.9";
const OUTSIDER = "192.0.2.50"; // a host that is NOT the proxy

async function remaining(app: FastifyInstance, remoteAddress: string, xff?: string): Promise<number> {
  const res = await app.inject({ method: "GET", url: "/health", remoteAddress, headers: xff ? { "x-forwarded-for": xff } : {} });
  expect(res.statusCode).toBe(200);
  const v = Number(res.headers["x-ratelimit-remaining"]);
  expect(Number.isFinite(v)).toBe(true);
  return v;
}

export function runTrustProxySuite({ appId, buildApp }: TrustProxySuiteOpts): void {
  describe(`${appId}: Fastify trustProxy from TRUST_PROXY (AM-P12-TRUSTPROXY)`, () => {
    const saved = process.env.TRUST_PROXY;
    let app: FastifyInstance | null = null;
    afterEach(async () => {
      if (app) await app.close();
      app = null;
      if (saved === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = saved;
    });

    it("via the configured proxy: X-Forwarded-For is the client (separate per-IP buckets for two real clients)", async () => {
      process.env.TRUST_PROXY = PROXY;
      app = await buildApp(false);
      const a1 = await remaining(app, PROXY, CLIENT_A);
      const a2 = await remaining(app, PROXY, CLIENT_A);
      const b1 = await remaining(app, PROXY, CLIENT_B);
      expect(a2).toBe(a1 - 1);
      expect(b1).toBe(a1); // client B has its own bucket — the proxy address did not collapse both clients into one
    });

    it("from a non-proxy address: a spoofed X-Forwarded-For is ignored (bucket = socket address)", async () => {
      process.env.TRUST_PROXY = PROXY;
      app = await buildApp(false);
      const viaProxyA = await remaining(app, PROXY, CLIENT_A);
      const spoof1 = await remaining(app, OUTSIDER, CLIENT_A);
      const spoof2 = await remaining(app, OUTSIDER, CLIENT_B);
      expect(spoof1).toBe(viaProxyA); // fresh bucket for the outsider, not client A's
      expect(spoof2).toBe(spoof1 - 1); // different spoofed clients collapse to the outsider's socket address
    });

    it("TRUST_PROXY unset: X-Forwarded-For is ignored even from the proxy address", async () => {
      delete process.env.TRUST_PROXY;
      app = await buildApp(false);
      const r1 = await remaining(app, PROXY, CLIENT_A);
      const r2 = await remaining(app, PROXY, CLIENT_B);
      expect(r2).toBe(r1 - 1);
    });

    it("a wildcard TRUST_PROXY refuses to start, naming the variable only", async () => {
      process.env.TRUST_PROXY = "true";
      await expect(buildApp(false)).rejects.toThrow(/FATAL: TRUST_PROXY/);
    });
  });
}
