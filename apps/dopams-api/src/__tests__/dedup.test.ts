import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { FastifyInstance } from "fastify";
import { buildTestApp, getAuthToken, isDatabaseReady, authInject } from "../test-helpers";
import { DB_READY } from "../test-db-ready";
import { query } from "../db";

let app: FastifyInstance;
let token: string;
let dbReady = false;

beforeAll(async () => {
  app = await buildTestApp();
  dbReady = await isDatabaseReady(app);
  if (dbReady) {
    token = await getAuthToken(app, "admin", "password");
  }
});

afterAll(async () => {
  await app.close();
});

describe("Dedup Routes", () => {
  it("POST /api/v1/dedup/scan without auth returns 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/dedup/scan",
      payload: {},
    });

    expect(res.statusCode).toBe(401);
  });

  it.skipIf(!DB_READY)("GET /api/v1/dedup/candidates returns candidates array", async () => {
    const res = await authInject(app, token, { method: "GET", url: "/api/v1/dedup/candidates" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty("candidates");
    expect(Array.isArray(body.candidates)).toBe(true);
    expect(body).toHaveProperty("total");
  });

  it.skipIf(!DB_READY)("POST /api/v1/dedup/scan triggers scan and returns count", async () => {
    const res = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/dedup/scan",
      payload: { minSimilarity: 0.8 },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty("candidatesFound");
    expect(body).toHaveProperty("minSimilarity");
  });
});

describe("Dedup scan match fields (TC-031, LLD FR-001 FX-11)", () => {
  it.skipIf(!DB_READY)("finds a near-duplicate pair and stores no null match fields", async () => {
    const analystToken = await getAuthToken(app, "analyst1", "password");
    for (const fullName of ["Ravi Kumar Reddy", "Ravi Kumar Redy"]) {
      const r = await authInject(app, analystToken, { method: "POST", url: "/api/v1/subjects", payload: { fullName } });
      expect(r.statusCode).toBe(201);
    }
    const res = await authInject(app, token, { method: "POST", url: "/api/v1/dedup/scan", payload: { minSimilarity: 0.5 } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).candidatesFound).toBeGreaterThanOrEqual(1);
    const nulls = await query(`SELECT count(*)::int AS n FROM dedup_candidate WHERE match_fields @> '[null]'::jsonb`);
    expect(nulls.rows[0].n).toBe(0);
  });
});
