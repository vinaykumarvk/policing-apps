// Chassis and machine routes: /health and /ready, POST /internal/outbox/sweep and the Pub/Sub push route for
// entity.observed.v1 answer only a Google OIDC bearer (stubbed verifier here), never a user token.
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, type PushTokenVerifier } from "@puda/api-core";
import { buildRegistryApp } from "../app";
import { OBSERVED_PUSH_PATH } from "../consumer";
import { newPool, observation, PS_A, resetRegistry, testApp, testConsumer, token } from "./helpers";

let pool: pg.Pool;
beforeAll(() => {
  pool = newPool();
});
afterAll(async () => {
  await pool?.end();
});
beforeEach(async () => {
  await resetRegistry(pool);
});

const verify: PushTokenVerifier = async (t, aud) => {
  if (t !== "good-oidc" || aud !== "https://entity-registry.test.invalid") throw new Error("rejected");
  return { email: "scheduler@test.invalid", email_verified: true };
};

describe("chassis routes", () => {
  it("/health and /ready answer without a token; /ready reports the database", async () => {
    const app = await testApp(pool);
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    const ready = await app.inject({ method: "GET", url: "/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toMatchObject({ status: "ok", checks: { db: "up" }, outbox_backlog: 0 });
    await app.close();
  });

  it("POST /internal/outbox/sweep: 401 without an OIDC bearer and with a user token; the sweep runs with a valid one", async () => {
    await ensureTestPlatformKey();
    let swept = 0;
    const app = await buildRegistryApp({
      pool,
      internalAudience: "https://entity-registry.test.invalid",
      sweep: async () => {
        swept++;
        return { published: 0, failed: 0 } as never;
      },
      pushConsumer: null,
      readiness: { consumerRunning: null, relayReady: () => true },
      verifyToken: verify,
      logger: false,
    });
    expect((await app.inject({ method: "POST", url: "/internal/outbox/sweep", payload: {} })).statusCode).toBe(401);
    const user = await token(["reviewer"]);
    expect((await app.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: `Bearer ${user}` }, payload: {} })).statusCode).toBe(401);
    expect(swept).toBe(0);
    const ok = await app.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer good-oidc" }, payload: {} });
    expect(ok.statusCode).toBe(200);
    expect(swept).toBe(1);
    // no pubsub: the push path is not mounted and not public
    expect((await app.inject({ method: "POST", url: OBSERVED_PUSH_PATH, payload: {} })).statusCode).toBe(401);
    await app.close();
  });

  it("EVENT_TRANSPORT=pubsub: POST /internal/pubsub/entity.observed.v1 applies a pushed observation (OIDC only)", async () => {
    await ensureTestPlatformKey();
    const { consumer } = testConsumer(pool);
    const app = await buildRegistryApp({
      pool,
      internalAudience: "https://entity-registry.test.invalid",
      sweep: async () => null,
      pushConsumer: consumer,
      readiness: { consumerRunning: null, relayReady: null },
      verifyToken: verify,
      logger: false,
    });
    const rec = { service: "dopams" as const, recordId: "subject:push-1", nodes: [PS_A[1]], input: { name: "Push Test", age: 40 } };
    const env = observation(rec);
    const body = { message: { data: Buffer.from(JSON.stringify(env)).toString("base64"), attributes: { schema: "entity.observed.v1" }, messageId: "1" } };
    expect((await app.inject({ method: "POST", url: OBSERVED_PUSH_PATH, payload: body })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: OBSERVED_PUSH_PATH, headers: { authorization: "Bearer bad" }, payload: body })).statusCode).toBe(401);
    const r = await app.inject({ method: "POST", url: OBSERVED_PUSH_PATH, headers: { authorization: "Bearer good-oidc" }, payload: body });
    expect(r.statusCode).toBe(204);
    const e = await app.inject({ method: "GET", url: "/api/v1/entities/by-source/dopams/subject:push-1", headers: { authorization: `Bearer ${await token(["viewer"])}` } });
    expect(e.statusCode).toBe(200);
    expect(e.json()).toMatchObject({ entity_type: "person", version: 1, records: [{ service: "dopams", record_id: "subject:push-1", status: "active" }] });
    await app.close();
  });
});
