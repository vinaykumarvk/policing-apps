// AM-P12-TRUSTPROXY (P19): parseTrustProxy + Fastify request.ip behaviour with the parsed value.
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { parseTrustProxy } from "../security/trust-proxy";

describe("parseTrustProxy (TRUST_PROXY)", () => {
  it("unset / empty / blanks -> false (trust no hop)", () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy("")).toBe(false);
    expect(parseTrustProxy("  , ")).toBe(false);
  });
  it("accepts IPv4, IPv6 and CIDR lists", () => {
    expect(parseTrustProxy("172.30.19.10")).toEqual(["172.30.19.10"]);
    expect(parseTrustProxy(" 172.30.19.0/24 , 127.0.0.1,::1, fd00::/8")).toEqual(["172.30.19.0/24", "127.0.0.1", "::1", "fd00::/8"]);
  });
  it.each(["true", "*", "0.0.0.0/0", "::/0", "0.0.0.0", "::", "loopback", "nginx", "10.0.0.1/33", "10.0.0.1/x", "10.0.0.1/8/8", "1,2"])(
    "rejects %s with the variable name only",
    (v) => {
      expect(() => parseTrustProxy(v)).toThrow(/^FATAL: TRUST_PROXY /);
      expect(() => parseTrustProxy(`10.0.0.1,${v}-secret-marker`)).toThrow(/^FATAL: TRUST_PROXY (?!.*secret-marker)/);
    },
  );
});

describe("Fastify request.ip with the parsed trustProxy", () => {
  async function ipOf(trustProxy: false | string[], remoteAddress: string, xff?: string): Promise<string> {
    const app = Fastify({ logger: false, trustProxy });
    app.get("/ip", async (req) => ({ ip: req.ip }));
    const res = await app.inject({ method: "GET", url: "/ip", remoteAddress, headers: xff ? { "x-forwarded-for": xff } : {} });
    await app.close();
    return (res.json() as { ip: string }).ip;
  }
  const proxy = parseTrustProxy("10.9.8.7");
  it("request from the proxy -> the forwarded client", async () => {
    expect(await ipOf(proxy, "10.9.8.7", "203.0.113.7")).toBe("203.0.113.7");
  });
  it("client-prepended spoof through the proxy -> the address nginx appended, not the spoof", async () => {
    // nginx sets X-Forwarded-For $remote_addr; even if a client value survived, only the right-most untrusted hop counts
    expect(await ipOf(proxy, "10.9.8.7", "6.6.6.6, 203.0.113.7")).toBe("203.0.113.7");
  });
  it("request from a non-proxy address with a spoofed header -> the socket address", async () => {
    expect(await ipOf(proxy, "192.0.2.50", "203.0.113.7")).toBe("192.0.2.50");
  });
  it("TRUST_PROXY unset -> header ignored", async () => {
    expect(await ipOf(parseTrustProxy(undefined), "10.9.8.7", "203.0.113.7")).toBe("10.9.8.7");
  });
});
