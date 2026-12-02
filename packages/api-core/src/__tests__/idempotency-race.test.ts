// AM-FLAKY-TC044 (phased-plan amendment, P09): the idempotency replay race. The cache row used to be written in
// onResponse — after the reply was sent — so a replay issued right after the first response could miss it (forensic
// crud.test.ts TC-044 failed intermittently). The middleware now reserves the key before handling and stores the 2xx
// response before sending it. These cases run 50 times each against an in-memory idempotency_cache whose queries
// resolve after random delays (the slow-INSERT interleaving that produced the flake).
import { describe, it, expect } from "vitest";
import Fastify, { FastifyInstance } from "fastify";
import { createIdempotencyMiddleware } from "../middleware/idempotency";
import type { QueryFn } from "../types";

const RUNS = 50;

function delay(maxMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * maxMs)));
}

/** In-memory idempotency_cache with the SQL shapes the middleware issues; every query yields for a random time. */
function fakeCache(maxDelayMs: number): QueryFn {
  const rows = new Map<string, { response_status: number; response_body: unknown }>();
  return (async (text: string, params: unknown[] = []) => {
    await delay(maxDelayMs);
    if (text.startsWith("SELECT response_status")) {
      const row = rows.get(String(params[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("INSERT INTO idempotency_cache")) {
      const key = String(params[0]);
      if (rows.has(key)) return { rows: [], rowCount: 0 };
      rows.set(key, { response_status: Number(params[1]), response_body: params[2] });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }) as QueryFn;
}

async function buildApp(queryFn: QueryFn, inFlightWaitMs?: number): Promise<{ app: FastifyInstance; calls: () => number }> {
  const app = Fastify({ logger: false });
  createIdempotencyMiddleware({ queryFn, ...(inFlightWaitMs ? { inFlightWaitMs } : {}) }).register(app);
  let handled = 0;
  app.post("/cases", async (_req, reply) => {
    handled += 1;
    const id = `case-${handled}`;
    await delay(5);
    return reply.code(201).send({ case: { case_id: id } });
  });
  app.post("/slow", async (_req, reply) => {
    handled += 1;
    await new Promise((r) => setTimeout(r, 200));
    return reply.code(201).send({ ok: true });
  });
  // async handler that calls reply.send() without returning the reply (common in the domain apps)
  app.post("/legacy", async (_req, reply) => {
    handled += 1;
    reply.code(201).send({ case: { case_id: `legacy-${handled}` } });
  });
  app.post("/fails", async (_req, reply) => {
    handled += 1;
    return reply.code(422).send({ error: "VALIDATION_ERROR", message: "bad" });
  });
  await app.ready();
  return { app, calls: () => handled };
}

const send = (app: FastifyInstance, url: string, key: string) =>
  app.inject({ method: "POST", url, headers: { "idempotency-key": key }, payload: {} });

describe("idempotency replay race (AM-FLAKY-TC044)", () => {
  it(`sequential replay right after the first response is always a replay (${RUNS} runs)`, async () => {
    for (let i = 0; i < RUNS; i++) {
      const { app, calls } = await buildApp(fakeCache(15));
      const first = await send(app, "/cases", `seq-${i}`);
      const second = await send(app, "/cases", `seq-${i}`);
      expect(first.statusCode).toBe(201);
      expect(second.headers["x-idempotent-replayed"]).toBe("true");
      expect(second.json().case.case_id).toBe(first.json().case.case_id);
      expect(calls()).toBe(1);
      await app.close();
    }
  });

  it(`handlers that do not return the reply still send one full body and replay it (${RUNS} runs)`, async () => {
    for (let i = 0; i < RUNS; i++) {
      const { app, calls } = await buildApp(fakeCache(15));
      const first = await send(app, "/legacy", `legacy-${i}`);
      const second = await send(app, "/legacy", `legacy-${i}`);
      expect(first.statusCode).toBe(201);
      expect(first.json().case.case_id).toBe("legacy-1");
      expect(second.headers["x-idempotent-replayed"]).toBe("true");
      expect(second.json().case.case_id).toBe("legacy-1");
      expect(calls()).toBe(1);
      await app.close();
    }
  });

  it(`concurrent requests with one key run the handler once and all get its response (${RUNS} runs)`, async () => {
    for (let i = 0; i < RUNS; i++) {
      const { app, calls } = await buildApp(fakeCache(10));
      const responses = await Promise.all(Array.from({ length: 4 }, () => send(app, "/cases", `con-${i}`)));
      expect(calls()).toBe(1);
      const ids = new Set(responses.map((r) => r.json().case.case_id));
      expect(ids.size).toBe(1);
      for (const r of responses) expect(r.statusCode).toBe(201);
      expect(responses.filter((r) => r.headers["x-idempotent-replayed"] === "true")).toHaveLength(3);
      await app.close();
    }
  });

  it("a replay still waiting after the in-flight limit gets 409 CONFLICT (existing contract code)", async () => {
    const { app, calls } = await buildApp(fakeCache(1), 50);
    const [first, second] = await Promise.all([send(app, "/slow", "slow-1"), delay(5).then(() => send(app, "/slow", "slow-1"))]);
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe("CONFLICT");
    expect(calls()).toBe(1);
    await app.close();
  });

  it("an error response is not cached and releases the key (the retry runs the handler again)", async () => {
    const { app, calls } = await buildApp(fakeCache(5));
    const first = await send(app, "/fails", "err-1");
    const second = await send(app, "/fails", "err-1");
    expect(first.statusCode).toBe(422);
    expect(second.statusCode).toBe(422);
    expect(second.headers["x-idempotent-replayed"]).toBeUndefined();
    expect(calls()).toBe(2);
    await app.close();
  });
});
