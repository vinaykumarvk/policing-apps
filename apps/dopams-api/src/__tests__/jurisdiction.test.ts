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

describe("Jurisdiction Routes", () => {
  it("GET /api/v1/units without auth returns 401", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/units",
    });

    expect(res.statusCode).toBe(401);
  });

  it.skipIf(!DB_READY)("GET /api/v1/units returns units array", async () => {
    const res = await authInject(app, token, { method: "GET", url: "/api/v1/units" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty("units");
    expect(Array.isArray(body.units)).toBe(true);
  });

  it.skipIf(!DB_READY)("POST /api/v1/units creates a unit", async () => {
    const res = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/units",
      payload: { unitName: "Test Unit", unitType: "DISTRICT" },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty("unit");
    expect(body.unit.unit_name).toBe("Test Unit");
  });

  it.skipIf(!DB_READY)("POST /api/v1/units/refresh-cache triggers refresh", async () => {
    const res = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/units/refresh-cache",
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.success).toBe(true);
    expect(body).toHaveProperty("refreshedAt");
  });
});

describe("Jurisdiction child unit and cache (TC-034, LLD FR-001 FX-13 / 066)", () => {
  it.skipIf(!DB_READY)("creates a child unit with a generated code and refreshes the cache", async () => {
    const tag = Date.now();
    const a = await authInject(app, token, { method: "POST", url: "/api/v1/units", payload: { unitName: `TC034 State ${tag}`, unitType: "STATE" } });
    expect(a.statusCode).toBe(201);
    const unitA = JSON.parse(a.body).unit;
    const b = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/units",
      payload: { unitName: `TC034 District ${tag}`, unitType: "DISTRICT", parentId: unitA.unit_id },
    });
    expect(b.statusCode).toBe(201);
    const unitB = JSON.parse(b.body).unit;
    expect(unitB.parent_id).toBe(unitA.unit_id);
    expect(unitB.level).toBe(1);
    expect(unitB.code).toMatch(/^OU-/);

    const refresh = await authInject(app, token, { method: "POST", url: "/api/v1/units/refresh-cache" });
    expect(refresh.statusCode).toBe(200);

    const list = await authInject(app, token, { method: "GET", url: "/api/v1/units" });
    expect(list.statusCode).toBe(200);
    const listed = JSON.parse(list.body).units.find((u: any) => u.unit_id === unitB.unit_id);
    expect(listed).toBeDefined();
    expect(listed.parent_id).toBe(unitA.unit_id);

    const cache = await query(`SELECT descendant_ids FROM jurisdiction_cache WHERE unit_id = $1`, [unitA.unit_id]);
    expect(cache.rows[0].descendant_ids).toContain(unitB.unit_id);
  });
});
