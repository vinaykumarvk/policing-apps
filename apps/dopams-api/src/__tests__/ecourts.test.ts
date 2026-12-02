import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { FastifyInstance } from "fastify";
import { buildTestApp, getAuthToken, isDatabaseReady, authInject } from "../test-helpers";
import { DB_READY } from "../test-db-ready";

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

describe("eCourts Routes", () => {
  it("GET /api/v1/court-cases without auth returns 401", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/court-cases",
    });

    expect(res.statusCode).toBe(401);
  });

  it.skipIf(!DB_READY)("GET /api/v1/court-cases returns court cases array", async () => {
    const res = await authInject(app, token, { method: "GET", url: "/api/v1/court-cases" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty("courtCases");
    expect(Array.isArray(body.courtCases)).toBe(true);
    expect(body).toHaveProperty("total");
  });

  it.skipIf(!DB_READY)("POST /api/v1/court-cases creates a court case entry", async () => {
    const cnr = `CNR-TEST-${Date.now()}`;
    const res = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/court-cases",
      payload: {
        cnrNumber: cnr,
        caseNumber: "CC/2026/001",
        courtName: "District Court, Test",
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty("courtCase");
    expect(body.courtCase.cnr_number).toBe(cnr);
  });

  it.skipIf(!DB_READY)("GET /api/v1/court-cases/:id returns 404 for missing UUID", async () => {
    const fakeId = "00000000-0000-0000-0000-000000000000";
    const res = await authInject(app, token, {
      method: "GET",
      url: `/api/v1/court-cases/${fakeId}`,
    });

    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("COURT_CASE_NOT_FOUND");
  });
});

describe("eCourts read types (TC-032, LLD FR-001 FX-08)", () => {
  it.skipIf(!DB_READY)("returns confidence_score as a number on GET by id and in the list", async () => {
    const cnr = `CNR-TC032-${Date.now()}`;
    const createRes = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/court-cases",
      payload: { cnrNumber: cnr, caseNumber: "CC/2026/032", courtName: "District Court, TC-032", confidenceScore: 0.35 },
    });
    expect(createRes.statusCode).toBe(201);
    const created = JSON.parse(createRes.body).courtCase;
    expect(created.confidence_score).toBe(0.35);

    const getRes = await authInject(app, token, { method: "GET", url: `/api/v1/court-cases/${created.court_case_id}` });
    expect(getRes.statusCode).toBe(200);
    const one = JSON.parse(getRes.body).courtCase;
    expect(one.confidence_score).toBe(0.35);
    expect(one.subject_name).toBeNull();

    const listRes = await authInject(app, token, { method: "GET", url: "/api/v1/court-cases?limit=200" });
    expect(listRes.statusCode).toBe(200);
    const row = JSON.parse(listRes.body).courtCases.find((c: any) => c.court_case_id === created.court_case_id);
    expect(row).toBeDefined();
    expect(row.confidence_score).toBe(0.35);
  });
});
