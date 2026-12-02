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

describe("Task Routes", () => {
  it("GET /api/v1/tasks/inbox without auth returns 401", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/tasks/inbox",
    });

    expect(res.statusCode).toBe(401);
  });

  it.skipIf(!DB_READY)("GET /api/v1/tasks/inbox returns tasks array with total", async () => {
    const res = await authInject(app, token, { method: "GET", url: "/api/v1/tasks/inbox" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty("tasks");
    expect(body).toHaveProperty("total");
    expect(Array.isArray(body.tasks)).toBe(true);
    expect(typeof body.total).toBe("number");
  });

  it.skipIf(!DB_READY)("GET /api/v1/tasks/inbox supports pagination", async () => {
    const res = await authInject(app, token, {
      method: "GET",
      url: "/api/v1/tasks/inbox?limit=5&offset=0",
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty("tasks");
    expect(body.tasks.length).toBeLessThanOrEqual(5);
  });

  it.skipIf(!DB_READY)("POST /api/v1/tasks/:id/action returns 404 for missing task", async () => {
    const fakeId = "00000000-0000-0000-0000-000000000000";
    const res = await authInject(app, token, {
      method: "POST",
      url: `/api/v1/tasks/${fakeId}/action`,
      payload: { action: "approve" },
    });

    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("TASK_NOT_FOUND");
  });
});

describe("Task action on an existing task (TC-027, LLD FR-001 FX-04)", () => {
  it.skipIf(!DB_READY)("reaches the workflow engine (409), not a 500 on assigned_to", async () => {
    const analystToken = await getAuthToken(app, "analyst1", "password");
    const leadRes = await authInject(app, analystToken, {
      method: "POST",
      url: "/api/v1/leads",
      payload: { sourceType: "HUMINT", summary: "TC-027 task action lead" },
    });
    expect(leadRes.statusCode).toBe(201);
    const lead = JSON.parse(leadRes.body).lead;
    const ins = await query(
      `INSERT INTO task (entity_type, entity_id, state_id, role_id, status)
       VALUES ('dopams_lead', $1, $2, 'INTELLIGENCE_ANALYST', 'PENDING') RETURNING task_id`,
      [lead.lead_id, lead.state_id],
    );
    const taskId = ins.rows[0].task_id;
    const res = await authInject(app, analystToken, {
      method: "POST",
      url: `/api/v1/tasks/${taskId}/action`,
      payload: { action: "NO_SUCH_ACTION" },
    });
    expect(res.statusCode).toBe(409);
  });
});
