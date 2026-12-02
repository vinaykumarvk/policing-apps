/**
 * Tests for FR-11 AC-03/04: Report approval timestamp and findings guard fix.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { FastifyInstance } from "fastify";
import { buildTestApp, getAuthToken, isDatabaseReady, authInject, NON_EXISTENT_UUID } from "../test-helpers";
import { DB_READY } from "../test-db-ready";
import { randomUUID } from "node:crypto";
import { hashPassword } from "@puda/api-core";
import { query } from "../db";
import { createStepUpSession } from "../middleware/auth";

let app: FastifyInstance;
let token: string | null;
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

describe("Report Approval & Findings Guard (FR-11)", () => {
  it("GET /api/v1/reports without auth returns 401", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/reports",
    });
    expect(res.statusCode).toBe(401);
  });

  it.skipIf(!DB_READY)("GET /api/v1/reports returns reports array", async () => {
    const res = await authInject(app, token!, "GET", "/api/v1/reports");
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toHaveProperty("reports");
    expect(Array.isArray(body.reports)).toBe(true);
  });

  it.skipIf(!DB_READY)("GET /api/v1/reports/:id with nonexistent id returns 404", async () => {
    const res = await authInject(app, token!, "GET", `/api/v1/reports/${NON_EXISTENT_UUID}`);
    expect(res.statusCode).toBe(404);
  });

  it.skipIf(!DB_READY)("POST /api/v1/reports/:id/transition requires valid transitionId", async () => {
    const res = await authInject(app, token!, "POST", `/api/v1/reports/${NON_EXISTENT_UUID}/transition`, {
      transitionId: "APPROVE",
    });
    // Non-existent report should fail
    expect([404, 409, 500]).toContain(res.statusCode);
  });
});

/** Test fixture: an active user with the given role and unit (null = no unit); returns a login token. */
async function fixtureUserToken(roleKey: string, unitCode: string | null): Promise<string> {
  const username = `fr001-${roleKey.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const password = `pw-${randomUUID()}`;
  await query(
    `INSERT INTO role (role_key, display_name, description) VALUES ($1, $1, 'FR-001 test fixture role') ON CONFLICT (role_key) DO NOTHING`,
    [roleKey],
  );
  const u = await query(
    `INSERT INTO user_account (username, password_hash, full_name, user_type, unit_id, is_active)
     VALUES ($1, $2, $1, 'OFFICER', (SELECT unit_id FROM organization_unit WHERE code = $3), TRUE) RETURNING user_id`,
    [username, await hashPassword(password), unitCode],
  );
  await query(`INSERT INTO user_role (user_id, role_id) SELECT $1, role_id FROM role WHERE role_key = $2`, [u.rows[0].user_id, roleKey]);
  const t = await getAuthToken(app, username, password);
  expect(t).toBeTruthy();
  return t!;
}

describe("Report reads (TC-040..TC-040d, LLD FR-001 FX-21)", () => {
  let reportId: string;

  beforeAll(async () => {
    if (!DB_READY) return;
    const examinerToken = (await getAuthToken(app, "examiner1", "password"))!;
    const supervisorToken = (await getAuthToken(app, "supervisor1", "password"))!;
    const me = JSON.parse((await authInject(app, examinerToken, "GET", "/api/v1/auth/me")).payload).user;
    const caseRes = await authInject(app, examinerToken, "POST", "/api/v1/cases", {
      title: "TC-040 case", caseType: "MOBILE_DEVICE", assignedTo: me.userId,
    });
    const caseId = JSON.parse(caseRes.payload).case.case_id;
    const reportRes = await authInject(app, examinerToken, "POST", "/api/v1/reports", { caseId, title: "TC-040 report" });
    reportId = JSON.parse(reportRes.payload).report.report_id;
    // FR-015 WP-5 (PC-001): PUBLISH consumes a platform MFA step-up — fixture precondition only (record #4 in
    // docs/reviews/fr015-requirement-driven-test-changes.md); TC-040..TC-040d assertions unchanged.
    const supervisor = JSON.parse((await authInject(app, supervisorToken, "GET", "/api/v1/auth/me")).payload).user;
    await createStepUpSession(supervisor.userId, "report_publish");
    for (const [tk, transitionId] of [[examinerToken, "SUBMIT"], [supervisorToken, "APPROVE"], [supervisorToken, "PUBLISH"]] as const) {
      const r = await authInject(app, tk, "POST", `/api/v1/reports/${reportId}/transition`, { transitionId });
      if (r.statusCode !== 200) throw new Error(`${transitionId} failed: ${r.payload}`);
    }
  });

  it.skipIf(!DB_READY)("TC-040 GET /reports/:id returns the report with content_jsonb; the PUBLISHED list contains it", async () => {
    const one = await authInject(app, token!, "GET", `/api/v1/reports/${reportId}`);
    expect(one.statusCode).toBe(200);
    const report = JSON.parse(one.payload).report;
    expect(report.report_id).toBe(reportId);
    expect(report).toHaveProperty("content_jsonb");
    const list = await authInject(app, token!, "GET", "/api/v1/reports?state_id=PUBLISHED&limit=200");
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.payload).reports.map((r: any) => r.report_id)).toContain(reportId);
  });

  it.skipIf(!DB_READY)("TC-040b a caller with no unit gets an empty list and 404", async () => {
    const t = await fixtureUserToken("FORENSIC_ANALYST", null);
    const list = await authInject(app, t, "GET", "/api/v1/reports");
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.payload)).toEqual({ reports: [], total: 0 });
    const one = await authInject(app, t, "GET", `/api/v1/reports/${reportId}`);
    expect(one.statusCode).toBe(404);
    expect(JSON.parse(one.payload).error).toBe("REPORT_NOT_FOUND");
  });

  it.skipIf(!DB_READY)("TC-040c PLATFORM_ADMINISTRATOR is denied on both reads", async () => {
    const t = await fixtureUserToken("PLATFORM_ADMINISTRATOR", "HQ");
    for (const url of ["/api/v1/reports", `/api/v1/reports/${reportId}`]) {
      const res = await authInject(app, t, "GET", url);
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.payload).error).toBe("FORBIDDEN");
    }
  });

  it.skipIf(!DB_READY)("TC-040d a caller of another unit cannot read the report (exact-unit scoping)", async () => {
    const t = await fixtureUserToken("FORENSIC_ANALYST", "DIST-1");
    const one = await authInject(app, t, "GET", `/api/v1/reports/${reportId}`);
    expect(one.statusCode).toBe(404);
    expect(JSON.parse(one.payload).error).toBe("REPORT_NOT_FOUND");
    const list = await authInject(app, t, "GET", "/api/v1/reports?limit=200");
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.payload).reports.map((r: any) => r.report_id)).not.toContain(reportId);
  });
});
