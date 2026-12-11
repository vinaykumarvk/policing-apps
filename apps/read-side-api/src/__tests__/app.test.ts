// Chassis and machine routes: /health and /ready, POST /internal/outbox/sweep and the Pub/Sub push routes
// /internal/pubsub/<topic> answer only a Google OIDC bearer (stubbed verifier here), never a user token.
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTestPlatformKey, type PushTokenVerifier } from "@puda/api-core";
import { buildReadSideApp } from "../app";
import { PUSH_PATHS, pushPathOf } from "../consumer";
import { PS_A, firEvent, newPool, nextFirId, resetReadSide, testApp, testConsumers, token } from "./helpers";

let pool: pg.Pool;
beforeAll(() => {
  pool = newPool();
});
afterAll(async () => {
  await pool?.end();
});
beforeEach(async () => {
  await resetReadSide(pool);
});

const verify: PushTokenVerifier = async (t, aud) => {
  if (t !== "good-oidc" || aud !== "https://read-side.test.invalid") throw new Error("rejected");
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
    const app = await buildReadSideApp({
      pool,
      internalAudience: "https://read-side.test.invalid",
      sweep: async () => {
        swept++;
        return { published: 0, failed: 0 } as never;
      },
      pushConsumers: null,
      readiness: { consumerRunning: null, relayReady: () => true },
      verifyToken: verify,
      logger: false,
    });
    expect((await app.inject({ method: "POST", url: "/internal/outbox/sweep", payload: {} })).statusCode).toBe(401);
    const user = await token();
    expect((await app.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: `Bearer ${user}` }, payload: {} })).statusCode).toBe(401);
    expect(swept).toBe(0);
    const ok = await app.inject({ method: "POST", url: "/internal/outbox/sweep", headers: { authorization: "Bearer good-oidc" }, payload: {} });
    expect(ok.statusCode).toBe(200);
    expect(swept).toBe(1);
    // no pubsub: the push paths are not mounted and not public
    for (const p of PUSH_PATHS) expect((await app.inject({ method: "POST", url: p, payload: {} })).statusCode).toBe(401);
    await app.close();
  });

  it("EVENT_TRANSPORT=pubsub: POST /internal/pubsub/cctns.fir.v1 applies a pushed FIR (OIDC only); a FIR pushed to another topic's route is dead-lettered", async () => {
    await ensureTestPlatformKey();
    const { consumers, dlq } = testConsumers(pool);
    const app = await buildReadSideApp({
      pool,
      internalAudience: "https://read-side.test.invalid",
      sweep: async () => null,
      pushConsumers: consumers,
      readiness: { consumerRunning: null, relayReady: null },
      verifyToken: verify,
      logger: false,
    });
    expect(PUSH_PATHS).toEqual([
      "/internal/pubsub/cctns.fir.v1",
      "/internal/pubsub/forensic.finding.v1",
      "/internal/pubsub/entity.observed.v1",
      "/internal/pubsub/entity.resolved.v1",
      "/internal/pubsub/entity.linked.v1",
    ]);
    const F = nextFirId();
    const env = firEvent(F, PS_A, 1);
    const body = { message: { data: Buffer.from(JSON.stringify(env)).toString("base64"), attributes: { schema: "cctns.fir.v1" }, messageId: "1" } };
    const path = pushPathOf("cctns.fir.v1");
    expect((await app.inject({ method: "POST", url: path, payload: body })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: path, headers: { authorization: "Bearer bad" }, payload: body })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: path, headers: { authorization: "Bearer good-oidc" }, payload: body })).statusCode).toBe(204);
    const r = await app.inject({ method: "GET", url: `/api/v1/case360/fir:${F}`, headers: { authorization: `Bearer ${await token()}` } });
    expect(r.statusCode).toBe(200);
    expect(r.json().case).toMatchObject({ fir_id: F, record_version: 1 });

    const wrong = await app.inject({ method: "POST", url: pushPathOf("entity.linked.v1"), headers: { authorization: "Bearer good-oidc" }, payload: body });
    expect(wrong.statusCode).toBe(204); // settled: dead-lettered, not applied
    expect(dlq.published.map((m) => m.topic)).toEqual(["entity.linked.v1.dlq"]);
    await app.close();
  });
});
