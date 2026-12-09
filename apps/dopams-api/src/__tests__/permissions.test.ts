import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { FastifyInstance } from "fastify";
import { buildTestApp, isDatabaseReady } from "../test-helpers";

let app: FastifyInstance;
let dbReady = false;

beforeAll(async () => {
  app = await buildTestApp();
  dbReady = await isDatabaseReady(app);
});

afterAll(async () => {
  await app.close();
});

describe("Authentication enforcement", () => {
  it("GET /api/v1/alerts returns 401 without token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/alerts" });
    expect(res.statusCode).toBe(401);
  });

  it("GET /api/v1/leads returns 401 without token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/leads" });
    expect(res.statusCode).toBe(401);
  });

  it("GET /api/v1/cases returns 401 without token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/cases" });
    expect(res.statusCode).toBe(401);
  });

  it("GET /api/v1/subjects returns 401 without token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/subjects" });
    expect(res.statusCode).toBe(401);
  });

  it("GET /api/v1/tasks/inbox returns 401 without token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/tasks/inbox" });
    expect(res.statusCode).toBe(401);
  });

  it("GET /api/v1/notifications returns 401 without token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/notifications" });
    expect(res.statusCode).toBe(401);
  });

  it("returns 401 with an invalid platform access token (pp_at_dopams cookie)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/alerts",
      cookies: { pp_at_dopams: "invalid.token.value" },
    });
    expect(res.statusCode).toBe(401);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe("TOKEN_INVALID");
  });

  it("health is public; the retired login route is not", async () => {
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);

    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "fake", password: "fake" },
    });
    expect(login.statusCode).toBe(401);
  });
});
