import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildTestApp, getAuthToken, authInject, isDatabaseReady } from "../test-helpers";
import { FastifyInstance } from "fastify";
import { DB_READY } from "../test-db-ready";

let app: FastifyInstance;
let token: string;
let dbReady = false;

const NON_EXISTENT_UUID = "00000000-0000-0000-0000-000000000000";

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

describe("Alert Lifecycle — GET /api/v1/alert-rules", () => {
  it.skipIf(!DB_READY)("returns an array of alert rules", async () => {
    const res = await authInject(app, token, "GET", "/api/v1/alert-rules");
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.rules).toBeInstanceOf(Array);
    expect(typeof body.total).toBe("number");
  });
});

describe("Alert Lifecycle — POST /api/v1/alert-rules", () => {
  it.skipIf(!DB_READY)("creates an alert rule", async () => {
    const res = await authInject(app, token, "POST", "/api/v1/alert-rules", {
      ruleName: "Test Critical Evidence Rule",
      entityType: "evidence",
      eventType: "CREATED",
      conditions: { severity: "CRITICAL" },
      alertType: "RULE_TRIGGERED",
      severity: "HIGH",
      slaHours: 12,
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.payload);
    expect(body.rule).toBeDefined();
    expect(body.rule.rule_id).toBeDefined();
    expect(body.rule.rule_name).toBe("Test Critical Evidence Rule");
  });
});

describe("Alert Lifecycle — POST /api/v1/alerts/:id/assign", () => {
  it("returns 401 without authentication", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/alerts/${NON_EXISTENT_UUID}/assign`,
      payload: { assignedTo: NON_EXISTENT_UUID },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("Alert rule RBAC and validation (TC-038, LLD FR-001 FX-20)", () => {
  it.skipIf(!DB_READY)("examiner (FORENSIC_ANALYST) cannot create; admin severity is validated; admin list contains the rule", async () => {
    const examinerToken = await getAuthToken(app, "examiner1", "password");
    const denied = await authInject(app, examinerToken!, {
      method: "POST",
      url: "/api/v1/alert-rules",
      payload: { ruleName: "TC-038 denied", entityType: "forensic_case", eventType: "CREATED" },
    });
    expect(denied.statusCode).toBe(403);
    expect(JSON.parse(denied.body).error).toBe("FORBIDDEN");

    const invalid = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/alert-rules",
      payload: { ruleName: "TC-038 invalid", entityType: "forensic_case", eventType: "CREATED", severity: "URGENT" },
    });
    expect(invalid.statusCode).toBe(400);
    expect(JSON.parse(invalid.body).error).toBe("VALIDATION_ERROR");

    const ruleName = `TC-038 rule ${Date.now()}`;
    const created = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/alert-rules",
      payload: { ruleName, entityType: "forensic_case", eventType: "CREATED", severity: "HIGH" },
    });
    expect(created.statusCode).toBe(201);
    const ruleId = JSON.parse(created.body).rule.rule_id;
    const list = await authInject(app, token, { method: "GET", url: "/api/v1/alert-rules?limit=200" });
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.body).rules.map((r: any) => r.rule_id)).toContain(ruleId);
  });
});
