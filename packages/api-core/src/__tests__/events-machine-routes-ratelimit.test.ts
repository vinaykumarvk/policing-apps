// R-P4-2/R-P4-5: OIDC machine routes (Pub/Sub push, outbox sweep) opt out of the per-IP limiters. Behind Cloud Run every
// caller shares the proxy's IP, so a 30/min mutation limit answered Pub/Sub with 429 until messages dead-lettered.
import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createApp } from "../app-builder";
import { createEventConsumer, memoryTransport, registerOutboxSweepRoute, registerPubSubPush } from "../events";
import { fakePool } from "./events-fake-pg";

const base = {
  apiTitle: "t", apiDescription: "t",
  authMiddleware: { register: () => {} } as any, auditLogger: { register: () => {} } as any,
  logWarnFn: () => {}, compression: false, swaggerUi: false,
};

describe("machine routes are exempt from rate limits", () => {
  it("150 rapid POSTs to push and sweep routes never answer 429 nor use the IP budget; an ordinary route still hits the global 100/min", async () => {
    const consumer = createEventConsumer({ consumer: "rl", pool: fakePool() as unknown as Pool, schema: "rl", dlq: memoryTransport(), async handle() {} });
    const app = await createApp({ ...base, domainRoutes: async (a) => {
      registerPubSubPush(a, consumer, { path: "/internal/pubsub/x.v1", audience: "https://aud", verifyToken: async () => { throw new Error("bad"); } });
      registerOutboxSweepRoute(a, { audience: "https://aud", verifyToken: async () => { throw new Error("bad"); }, sweep: async () => ({ published: 0, failed: 0 }) } as any);
      a.post("/api/v1/ordinary", async () => ({ ok: true }));
    } }, false);
    const codes = async (url: string, n: number) => { const s = new Set<number>(); for (let i = 0; i < n; i++) s.add((await app.inject({ method: "POST", url, headers: { authorization: "Bearer t" } })).statusCode); return s; };
    expect([...(await codes("/internal/pubsub/x.v1", 150))]).toEqual([401]);
    expect([...(await codes("/internal/outbox/sweep", 150))]).toEqual([401]);
    expect((await codes("/api/v1/ordinary", 101)).has(429)).toBe(true);
    await app.close();
  });
});
