// Rate-limit scoping: (1) the 30/min mutation limit applies (the onRoute hook that sets it runs before
// @fastify/rate-limit reads route config); (2) limits are kept per verified user, not per proxy IP, so officers behind
// Cloud Run / the platform-web edge do not share one budget; requests without a verified user still count per IP.
import { describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createApp, rateLimitKey } from "../app-builder";

// The auth middleware stand-in sets request.authUser from x-test-user in an app-level onRequest hook, as
// platform-token-auth does after verifying the token.
const authMiddleware = {
  register: (app: FastifyInstance) => {
    app.addHook("onRequest", async (request) => {
      const u = request.headers["x-test-user"];
      if (typeof u === "string") (request as any).authUser = { userId: u };
    });
  },
} as any;

const base = {
  apiTitle: "t", apiDescription: "t", authMiddleware, auditLogger: { register: () => {} } as any,
  logWarnFn: () => {}, compression: false, swaggerUi: false,
};

async function build() {
  return createApp({ ...base, domainRoutes: async (a) => {
    a.post("/api/v1/thing", async () => ({ ok: true }));
    a.get("/api/v1/thing", async () => ({ ok: true }));
  } }, false);
}

async function firstLimited(app: FastifyInstance, method: "GET" | "POST", n: number, user?: string): Promise<number | null> {
  for (let i = 1; i <= n; i++) {
    const r = await app.inject({ method, url: "/api/v1/thing", headers: user ? { "x-test-user": user } : {} });
    if (r.statusCode === 429) return i;
  }
  return null;
}

describe("rate-limit scoping", () => {
  it("mutations are limited at 30/min (the 31st POST answers 429)", async () => {
    const app = await build();
    expect(await firstLimited(app, "POST", 40, "officer-a")).toBe(31);
    await app.close();
  });

  it("reads keep the global 100/min", async () => {
    const app = await build();
    expect(await firstLimited(app, "GET", 110, "officer-a")).toBe(101);
    await app.close();
  });

  it("each verified user has an own budget behind one shared IP", async () => {
    const app = await build();
    expect(await firstLimited(app, "POST", 31, "officer-a")).toBe(31);
    expect(await firstLimited(app, "POST", 30, "officer-b")).toBeNull();
    await app.close();
  });

  it("requests without a verified user share the IP budget", async () => {
    const app = await build();
    expect(await firstLimited(app, "POST", 31)).toBe(31);
    expect(await firstLimited(app, "POST", 1, "officer-c")).toBeNull();
    await app.close();
  });

  it("rateLimitKey: user when verified, else ip", () => {
    expect(rateLimitKey({ authUser: { userId: "u1" }, ip: "10.0.0.1" } as any)).toBe("user:u1");
    expect(rateLimitKey({ ip: "10.0.0.1" } as any)).toBe("ip:10.0.0.1");
    expect(rateLimitKey({ authUser: { userId: "" }, ip: "10.0.0.1" } as any)).toBe("ip:10.0.0.1");
  });
});
