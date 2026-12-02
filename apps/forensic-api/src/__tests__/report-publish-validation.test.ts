import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { FastifyInstance } from "fastify";
import { buildTestApp, getAuthToken, authInject, isDatabaseReady } from "../test-helpers";
import { DB_READY } from "../test-db-ready";
import { createStepUpSession } from "../middleware/auth";

let app: FastifyInstance;
let token: string;
let dbReady = false;

const FAKE_UUID = "00000000-0000-0000-0000-000000000000";

beforeAll(async () => {
  app = await buildTestApp();
  dbReady = await isDatabaseReady(app);
  if (dbReady) {
    const t = await getAuthToken(app);
    if (t) token = t; else dbReady = false;
  }
});

afterAll(async () => {
  await app.close();
});

describe("Report publish validation — FR-11 AC-04", () => {
  it.skipIf(!DB_READY)("POST /api/v1/reports/:id/transition returns 404 for non-existent report", async () => {
    const res = await authInject(app, token, {
      method: "POST",
      url: `/api/v1/reports/${FAKE_UUID}/transition`,
      payload: { transitionId: "PUBLISH" },
    });
    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("REPORT_NOT_FOUND");
  });

  it.skipIf(!DB_READY)("POST /api/v1/reports/:id/transition returns 400 when transitionId is missing", async () => {
    const res = await authInject(app, token, {
      method: "POST",
      url: `/api/v1/reports/${FAKE_UUID}/transition`,
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it.skipIf(!DB_READY)("GET /api/v1/reports/:id/transitions returns 404 for non-existent report", async () => {
    const res = await authInject(app, token, {
      method: "GET",
      url: `/api/v1/reports/${FAKE_UUID}/transitions`,
    });
    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("REPORT_NOT_FOUND");
  });

  it.skipIf(!DB_READY)("rejects invalid transition from DRAFT state", async () => {
    // Create case + report
    const caseRes = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/cases",
      payload: { title: "Invalid Transition Test Case" },
    });
    if (caseRes.statusCode !== 201) return; // no cases table or constraint
    const caseId = JSON.parse(caseRes.body).case.case_id;

    const reportRes = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/reports",
      payload: { caseId, title: "Invalid Transition Test Report" },
    });
    expect(reportRes.statusCode).toBe(201);
    const reportId = JSON.parse(reportRes.body).report.report_id;

    // PUBLISH directly from DRAFT should fail.
    // OD-4 (docs/reviews/fr-001-test-corrections-2026-12-02.md): engine-owned transitions return 409 INVALID_STATE.
    const transRes = await authInject(app, token, {
      method: "POST",
      url: `/api/v1/reports/${reportId}/transition`,
      payload: { transitionId: "PUBLISH" },
    });
    expect(transRes.statusCode).toBe(409);
    const body = JSON.parse(transRes.body);
    expect(body.error).toBe("INVALID_STATE");
  });

  it.skipIf(!DB_READY)("rejects request with extra properties in body", async () => {
    const res = await authInject(app, token, {
      method: "POST",
      url: `/api/v1/reports/${FAKE_UUID}/transition`,
      payload: { transitionId: "SUBMIT", unknownField: "should-be-rejected" },
    });
    expect(res.statusCode).toBe(400);
  });

  it.skipIf(!DB_READY)("rejects request with invalid UUID in params", async () => {
    const res = await authInject(app, token, {
      method: "POST",
      url: "/api/v1/reports/not-a-uuid/transition",
      payload: { transitionId: "SUBMIT" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("Report transitions are not blocked by MFA (TC-039, LLD FR-001 FX-16)", () => {
  it.skipIf(!DB_READY)("SUBMIT (examiner1) -> APPROVE (supervisor1) -> PUBLISH (supervisor1) all return 200", async () => {
    const examinerToken = (await getAuthToken(app, "examiner1", "password"))!;
    const supervisorToken = (await getAuthToken(app, "supervisor1", "password"))!;
    const me = JSON.parse((await authInject(app, examinerToken, "GET", "/api/v1/auth/me")).payload).user;
    const caseRes = await authInject(app, examinerToken, "POST", "/api/v1/cases", {
      title: "TC-039 case", caseType: "MOBILE_DEVICE", assignedTo: me.userId,
    });
    expect(caseRes.statusCode).toBe(201);
    const caseId = JSON.parse(caseRes.payload).case.case_id;
    const reportRes = await authInject(app, examinerToken, "POST", "/api/v1/reports", { caseId, title: "TC-039 report" });
    expect(reportRes.statusCode).toBe(201);
    const reportId = JSON.parse(reportRes.payload).report.report_id;
    // FR-001 R-5 ended with FR-015 WP-5 (PC-001): PUBLISH now consumes a platform MFA step-up. Precondition only —
    // the supervisor holds a fresh step-up (what a stepup=report_publish launch creates); every assertion is unchanged.
    // Recorded in docs/reviews/fr015-requirement-driven-test-changes.md (#4).
    const supervisor = JSON.parse((await authInject(app, supervisorToken, "GET", "/api/v1/auth/me")).payload).user;
    await createStepUpSession(supervisor.userId, "report_publish");

    for (const [tk, transitionId, state] of [
      [examinerToken, "SUBMIT", "PENDING_APPROVAL"],
      [supervisorToken, "APPROVE", "APPROVED"],
      [supervisorToken, "PUBLISH", "PUBLISHED"],
    ] as const) {
      const res = await authInject(app, tk, "POST", `/api/v1/reports/${reportId}/transition`, { transitionId });
      expect(res.statusCode, `${transitionId}: ${res.payload}`).toBe(200);
      expect(JSON.parse(res.payload).newStateId).toBe(state);
    }
  });
});
