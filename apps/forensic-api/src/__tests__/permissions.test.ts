import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  buildTestApp,
  getAuthToken,
  authInject,
  TestApp,
  SEED_USERS,
} from "../test-helpers";

let app: TestApp;
let dbReady = false;
let examinerToken: string;

beforeAll(async () => {
  app = await buildTestApp();
  const t = await getAuthToken(
    app,
    SEED_USERS.examiner.username,
    SEED_USERS.examiner.password,
  );
  if (t) {
    examinerToken = t;
    dbReady = true;
  }
});

afterAll(async () => {
  await app.close();
});

describe("Permissions — Unauthenticated access", () => {
  it("returns 401 for GET /api/v1/cases without token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/cases" });
    expect(res.statusCode).toBe(401);
    const body = JSON.parse(res.payload);
    expect(body.error.code).toBe("TOKEN_MISSING"); // ADR-006 P1-04 refusal shape
  });

  it("returns 401 for GET /api/v1/tasks/inbox without token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/tasks/inbox" });
    expect(res.statusCode).toBe(401);
  });

  it("returns 401 for GET /api/v1/notifications without token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/notifications" });
    expect(res.statusCode).toBe(401);
  });

  it("returns 401 for GET /api/v1/search?q=test without token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/search?q=test" });
    expect(res.statusCode).toBe(401);
  });
});

describe("Permissions — Invalid token", () => {
  it("returns 401 for requests with an invalid platform access token (pp_at_forensic cookie)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/cases",
      cookies: { pp_at_forensic: "invalid-token-value" },
    });
    expect(res.statusCode).toBe(401);
    const body = JSON.parse(res.payload);
    expect(body.error.code).toBe("TOKEN_INVALID");
  });
});

describe("Permissions — Public routes", () => {
  it("GET /health does not require auth", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.status).toBe("ok");
  });

  it("the retired login and logout routes are not public (no token -> 401)", async () => {
    for (const url of ["/api/v1/auth/login", "/api/v1/auth/logout"]) {
      const res = await app.inject({ method: "POST", url, payload: { username: SEED_USERS.examiner.username } });
      expect(res.statusCode, url).toBe(401);
    }
  });
});

describe("Permissions — Authenticated access works", () => {
  it("GET /api/v1/cases succeeds with valid token", async () => {
    if (!dbReady) return;

    const res = await authInject(app, examinerToken, "GET", "/api/v1/cases");
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.cases).toBeInstanceOf(Array);
  });
});
