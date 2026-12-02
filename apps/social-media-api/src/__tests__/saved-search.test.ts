/**
 * Integration tests for Social Media API saved search routes.
 * Covers: list, create, and unauthenticated access.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildTestApp, getAuthToken, authInject, isDatabaseReady } from "../test-helpers";
import { FastifyInstance } from "fastify";
import { DB_READY } from "../test-db-ready";

describe("Social Media API — Saved Searches", () => {
  let app: FastifyInstance;
  let token: string;
  let dbReady = false;

  beforeAll(async () => {
    app = await buildTestApp();
    dbReady = await isDatabaseReady(app);
    if (dbReady) {
      token = await getAuthToken(app);
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it("GET /api/v1/saved-searches without auth returns 401", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/saved-searches" });
    expect(res.statusCode).toBe(401);
  });

  it.skipIf(!DB_READY)("GET /api/v1/saved-searches returns array with total", async () => {
    const res = await authInject(app, token, "GET", "/api/v1/saved-searches");
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(Array.isArray(body.savedSearches)).toBe(true);
    expect(typeof body.total).toBe("number");
  });

  it.skipIf(!DB_READY)("POST /api/v1/saved-searches creates a saved search", async () => {
    const res = await authInject(app, token, "POST", "/api/v1/saved-searches", {
      searchName: "Integration Test Search",
      queryJsonb: { platform: "twitter", keywords: ["test"] },
      alertOnMatch: false,
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.payload);
    expect(body.savedSearch).toBeDefined();
    expect(body.savedSearch.search_name).toBe("Integration Test Search");
    expect(body.savedSearch.alert_on_match).toBe(false);
    expect(body.savedSearch.search_id).toBeDefined();
  });

  it.skipIf(!DB_READY)("TC-028 POST /api/v1/saved-searches with an undeclared field is rejected (strict validation, LLD FR-001 D-3)", async () => {
    const res = await authInject(app, token, "POST", "/api/v1/saved-searches", {
      searchName: "TC-028 strict",
      queryJsonb: { keywords: ["x"] },
      foo: "not declared",
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error).toBe("VALIDATION_ERROR");
  });

  it.skipIf(!DB_READY)("TC-029 saved-search lifecycle: create, list, get, delete (LLD FR-001 FX-23)", async () => {
    const me = JSON.parse((await authInject(app, token, "GET", "/api/v1/auth/me")).payload).user;
    const created = await authInject(app, token, "POST", "/api/v1/saved-searches", {
      searchName: "TC-029 lifecycle",
      queryJsonb: { keywords: ["tc029"] },
    });
    expect(created.statusCode).toBe(201);
    const ss = JSON.parse(created.payload).savedSearch;
    expect(ss.created_by).toBe(me.userId);
    expect([0, null]).toContain(ss.result_count);

    const list = await authInject(app, token, "GET", "/api/v1/saved-searches?limit=200");
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.payload).savedSearches.map((s: any) => s.search_id)).toContain(ss.search_id);

    const one = await authInject(app, token, "GET", `/api/v1/saved-searches/${ss.search_id}`);
    expect(one.statusCode).toBe(200);

    const del = await authInject(app, token, "DELETE", `/api/v1/saved-searches/${ss.search_id}`);
    expect(del.statusCode).toBe(200);
    const gone = await authInject(app, token, "GET", `/api/v1/saved-searches/${ss.search_id}`);
    expect(gone.statusCode).toBe(404);
  });
});
