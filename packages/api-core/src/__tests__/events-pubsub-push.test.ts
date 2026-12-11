// ADR-006 D-P4-1 / R-P4-5: Pub/Sub push handler — OIDC only (401), push-envelope shape (400), 204 settled, 500 unsettled.
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { buildEnvelope, createEventConsumer, memoryTransport, registerPubSubPush, type EventTransport } from "../events";
import { fakePool } from "./events-fake-pg";
import { firArgs } from "./events-fixtures";

const AUD = "https://unit.example/push";
const quiet = { warn() {}, error() {} };

async function setup(dlq: EventTransport = memoryTransport()) {
  const p = fakePool();
  let calls = 0;
  const seenAud: string[] = [];
  const consumer = createEventConsumer({
    consumer: "unit-push", pool: p as unknown as Pool, schema: "unit_evt", dlq, retryDelayMs: 0, logger: quiet, maxAttempts: 1,
    async handle(e, c) { calls++; await c.query("SIDE_EFFECT", [e.event_key]); if (e.event_key.startsWith("960009")) throw new Error("boom"); },
  });
  const app = Fastify({ logger: false });
  registerPubSubPush(app, consumer, {
    path: "/internal/events/unit", audience: AUD, logger: quiet,
    async verifyToken(token, audience) { seenAud.push(audience); if (token !== "good-oidc") throw new Error("bad token"); return { email: "push@unit.iam.gserviceaccount.com" }; },
  });
  await app.ready();
  const body = (env: unknown, attributes: Record<string, string> = { schema: "cctns.fir.v1" }) => ({
    message: { data: Buffer.from(typeof env === "string" ? env : JSON.stringify(env)).toString("base64"), attributes, messageId: "1" },
    subscription: "projects/p/subscriptions/s",
  });
  const inj = (auth: string | null, payload: unknown) =>
    app.inject({ method: "POST", url: "/internal/events/unit", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, payload: payload as object });
  return { app, inj, body, calls: () => calls, seenAud };
}

describe("registerPubSubPush", () => {
  it("401 without a bearer or with a token the verifier rejects; the handler is not called", async () => {
    const { app, inj, body, calls, seenAud } = await setup();
    const b = body(buildEnvelope(firArgs(960001)));
    expect((await inj(null, b)).statusCode).toBe(401);
    expect((await inj("Basic abc", b)).statusCode).toBe(401);
    expect((await inj("Bearer wrong", b)).statusCode).toBe(401);
    expect(seenAud).toEqual([AUD]);
    expect(calls()).toBe(0);
    await app.close();
  });

  it("400 for a body that is not a Pub/Sub push envelope", async () => {
    const { app, inj } = await setup();
    expect((await inj("Bearer good-oidc", { nope: 1 })).statusCode).toBe(400);
    expect((await inj("Bearer good-oidc", { message: { data: 42 } })).statusCode).toBe(400);
    expect((await inj("Bearer good-oidc", { message: { data: "!!not base64!!" } })).statusCode).toBe(400);
    await app.close();
  });

  it("204 for processed, duplicate and dead-lettered (handler called once)", async () => {
    const dlq = memoryTransport();
    const { app, inj, body, calls } = await setup(dlq);
    const e = buildEnvelope(firArgs(960001));
    expect((await inj("Bearer good-oidc", body(e))).statusCode).toBe(204);
    expect((await inj("Bearer good-oidc", body(e))).statusCode).toBe(204);
    expect(calls()).toBe(1);
    expect((await inj("Bearer good-oidc", body({ ...e, event_key: "960002:1", data: {} }))).statusCode).toBe(204);
    expect((await inj("Bearer good-oidc", body(buildEnvelope(firArgs(960009))))).statusCode).toBe(204);
    expect(dlq.published.map((m) => m.topic)).toEqual(["cctns.fir.v1.dlq", "cctns.fir.v1.dlq"]);
    await app.close();
  });

  it("works without the schema attribute when the envelope names its topic", async () => {
    const { app, inj, body, calls } = await setup();
    expect((await inj("Bearer good-oidc", body(buildEnvelope(firArgs(960003)), {}))).statusCode).toBe(204);
    expect(calls()).toBe(1);
    expect((await inj("Bearer good-oidc", body("not json", {}))).statusCode).toBe(400);
    await app.close();
  });

  it("500 only when the DLQ publish fails (Pub/Sub retries)", async () => {
    const bad: EventTransport = { async publish() { throw new Error("dlq down"); }, async ensureTopics() {}, async close() {} };
    const { app, inj, body } = await setup(bad);
    expect((await inj("Bearer good-oidc", body(buildEnvelope(firArgs(960009))))).statusCode).toBe(500);
    expect((await inj("Bearer good-oidc", body(buildEnvelope(firArgs(960004))))).statusCode).toBe(204);
    await app.close();
  });
});
