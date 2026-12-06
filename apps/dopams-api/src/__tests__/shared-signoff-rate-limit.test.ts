// PPB-002 / P11 security review S4 (AM-PPB002): the sign-off route limiter (signoffRateLimit, 60 / min) counts in this
// app's own database (ai_signoff_rate_limit, ai-signoff migration 004) across every api instance, keeps 429
// RATE_LIMITED, and fails closed (503 AUTH_STATE_UNAVAILABLE) when the counter table cannot be written. The app's
// other limiters stay in process (no rows for them).
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SIGNOFF_RATE_LIMIT } from "@puda/ai-signoff";
import { buildApp } from "../app";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";
import { DISTRICT, concur, delegationToken, inject, posting, setupFr012, type Fr012Env, type Officer } from "./fr012-fixtures";

let env: Fr012Env;
let second: FastifyInstance;
let signer: Officer;
let credential: string; // platform delegation token (aud=dopams): the API-SIGN credential, as in delegation.test.ts

beforeAll(async () => {
  if (!DB_READY) return;
  env = await setupFr012();
  second = await buildApp(false); // a second api instance on the same database
  await second.ready();
  signer = await env.officer("ppb002-rl", ["SUPERVISORY_OFFICER"], [posting(DISTRICT, 4)]);
  credential = await delegationToken(env.pair, { aud: "dopams", username: signer.username, postings: [posting(DISTRICT, 5, "DIG", "Deputy Inspector General")] });
});

afterAll(async () => {
  await env?.app.close();
  await second?.close();
  vi.unstubAllEnvs();
});

const signoff = (app: FastifyInstance) => inject(app, credential, "POST", `/api/v1/ai-outputs/${randomUUID()}/signoff`, concur());

describe("PPB-002 shared sign-off rate limit (dopams)", () => {
  it.skipIf(!DB_READY)("counts sign-off requests to two instances together; 429 RATE_LIMITED after the limit on both", async () => {
    await query("DELETE FROM ai_signoff_rate_limit");
    const max = SIGNOFF_RATE_LIMIT.max;
    for (let i = 0; i < max; i++) {
      const r = await signoff(i % 2 === 0 ? env.app : second);
      expect(r.statusCode, `request ${i + 1}: ${r.body}`).not.toBe(429);
    }
    for (const app of [env.app, second]) {
      const r = await signoff(app);
      expect([r.statusCode, JSON.parse(r.body).error]).toEqual([429, "RATE_LIMITED"]);
    }
    const rows = await query("SELECT key, hits FROM ai_signoff_rate_limit");
    expect(rows.rows.map((r) => r.hits)).toEqual([max + 2]); // one shared row; every request counted once
    expect(String(rows.rows[0].key)).toMatch(/signoff:/); // only the sign-off limiter is shared
  });

  it.skipIf(!DB_READY)("fails closed: the counter table unavailable → 503 AUTH_STATE_UNAVAILABLE, never allowed", async () => {
    await query("ALTER TABLE ai_signoff_rate_limit RENAME TO ai_signoff_rate_limit_ppb002_off");
    try {
      const r = await signoff(second);
      expect([r.statusCode, JSON.parse(r.body).error, r.headers["retry-after"]]).toEqual([503, "AUTH_STATE_UNAVAILABLE", "5"]);
    } finally {
      await query("ALTER TABLE ai_signoff_rate_limit_ppb002_off RENAME TO ai_signoff_rate_limit");
    }
    // other routes are not affected by the shared store (their limiters stay in process)
    const h = await second.inject({ method: "GET", url: "/health" });
    expect(h.statusCode).toBe(200);
  });
});
