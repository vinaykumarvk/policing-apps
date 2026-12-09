// ADR-006 D-P1-5 forensic report PUBLISH: the step-up is the platform access token's stepup_at claim (set by
// platform-api within 15 minutes of a TOTP re-verification). Every path to PUBLISHED (report transition route and the
// generic task-action route) needs a fresh claim; a missing or stale claim -> 403 {error.code: STEP_UP_REQUIRED} with
// the report state unchanged. Replaces the stepup_session / launch-exchange suite (stepup-report-publish.test.ts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";
import { authInject, buildTestApp, getAuthToken, tokenFor } from "../test-helpers";

let app: FastifyInstance;
let examinerToken: string;
let examinerId: string;
let supervisorId: string;
// A dedicated SUPERVISOR (same unit as supervisor1), so audit rows of other suites never satisfy these cases.
const supervisorName = `stepup-sup-${randomUUID().slice(0, 8)}`;
const nowS = () => Math.floor(Date.now() / 1000);

/** Supervisor token; `stepupAgeS` = seconds since the platform step-up (undefined = no claim). */
const supervisor = (stepupAgeS?: number) => {
  if (stepupAgeS === undefined) return tokenFor(supervisorName);
  const stepupAt = nowS() - stepupAgeS;
  return tokenFor(supervisorName, { stepupAt, authTime: stepupAt - 60 });
};

beforeAll(async () => {
  app = await buildTestApp();
  if (!DB_READY) return;
  const created = await query(
    `INSERT INTO user_account (username, password_hash, full_name, user_type, unit_id, is_active)
     SELECT $1, $2, $1, 'OFFICER', unit_id, TRUE FROM user_account WHERE username = 'supervisor1' RETURNING user_id`,
    [supervisorName, `!disabled-${randomUUID()}`],
  );
  supervisorId = created.rows[0].user_id;
  await query(`INSERT INTO user_role (user_id, role_id) SELECT $1, role_id FROM role WHERE role_key = 'SUPERVISOR'`, [supervisorId]);
  examinerToken = await getAuthToken(app, "examiner1");
  examinerId = (await query(`SELECT user_id FROM user_account WHERE username = 'examiner1'`)).rows[0].user_id;
});

afterAll(async () => {
  await app?.close();
});

/** case -> report -> SUBMIT (examiner1) -> APPROVE (dedicated supervisor, no step-up needed): ready to publish. */
async function approvedReport(title: string): Promise<string> {
  const caseRes = await authInject(app, examinerToken, "POST", "/api/v1/cases", {
    title: `${title} case`, caseType: "MOBILE_DEVICE", assignedTo: examinerId,
  });
  expect(caseRes.statusCode, caseRes.payload).toBe(201);
  const caseId = JSON.parse(caseRes.payload).case.case_id;
  const reportRes = await authInject(app, examinerToken, "POST", "/api/v1/reports", { caseId, title });
  expect(reportRes.statusCode, reportRes.payload).toBe(201);
  const reportId = JSON.parse(reportRes.payload).report.report_id;
  const approver = await supervisor();
  for (const [tk, transitionId] of [[examinerToken, "SUBMIT"], [approver, "APPROVE"]] as const) {
    const res = await authInject(app, tk, "POST", `/api/v1/reports/${reportId}/transition`, { transitionId });
    expect(res.statusCode, `${transitionId}: ${res.payload}`).toBe(200);
  }
  return reportId;
}

const publish = (token: string, reportId: string) =>
  authInject(app, token, "POST", `/api/v1/reports/${reportId}/transition`, { transitionId: "PUBLISH" });
const stateOf = async (reportId: string) =>
  (await query(`SELECT state_id FROM report WHERE report_id = $1`, [reportId])).rows[0].state_id as string;
const expectStepUpRequired = (res: { statusCode: number; payload: string }) => {
  expect(res.statusCode, res.payload).toBe(403);
  const body = JSON.parse(res.payload);
  expect(body.error.code).toBe("STEP_UP_REQUIRED");
  expect(body.error.action).toBe("report_publish");
};

describe("report PUBLISH needs the platform step-up claim", () => {
  it.skipIf(!DB_READY)("no stepup_at -> 403 STEP_UP_REQUIRED, state unchanged", async () => {
    const reportId = await approvedReport("no claim");
    expectStepUpRequired(await publish(await supervisor(), reportId));
    expect(await stateOf(reportId)).toBe("APPROVED");
  });

  it.skipIf(!DB_READY)("stepup_at older than 15 minutes -> 403 STEP_UP_REQUIRED, state unchanged", async () => {
    const reportId = await approvedReport("stale claim");
    expectStepUpRequired(await publish(await supervisor(16 * 60), reportId));
    expect(await stateOf(reportId)).toBe("APPROVED");
  });

  it.skipIf(!DB_READY)("fresh stepup_at -> 200 PUBLISHED, audited against the platform session (no token in the audit)", async () => {
    const reportId = await approvedReport("fresh claim");
    const token = await supervisor(30);
    const res = await publish(token, reportId);
    expect(res.statusCode, res.payload).toBe(200);
    expect(await stateOf(reportId)).toBe("PUBLISHED");
    const audit = (
      await query(
        `SELECT entity_type, payload_jsonb FROM audit_event WHERE actor_id = $1 AND event_type = 'forensic.stepup:use'
          AND payload_jsonb->>'reportId' = $2`,
        [supervisorId, reportId],
      )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].entity_type).toBe("platform_session");
    expect(audit[0].payload_jsonb.action).toBe("report_publish");
    expect(JSON.stringify(audit[0])).not.toContain(token);
  });

  it.skipIf(!DB_READY)("other transitions (SUBMIT, APPROVE) need no step-up", async () => {
    const reportId = await approvedReport("other transitions");
    expect(await stateOf(reportId)).toBe("APPROVED");
  });
});

describe("every path to PUBLISHED needs the claim (task-action route)", () => {
  const openTask = async (reportId: string) =>
    (
      await query(
        `INSERT INTO task (entity_type, entity_id, state_id, role_id, status)
         VALUES ('forensic_report', $1, 'APPROVED', 'SUPERVISOR', 'PENDING') RETURNING task_id`,
        [reportId],
      )
    ).rows[0]?.task_id as string | undefined;

  it.skipIf(!DB_READY)("POST /api/v1/tasks/:id/action PUBLISH without the claim -> 403; with a fresh claim -> 200 PUBLISHED", async () => {
    const reportId = await approvedReport("task-action report");
    const taskId = await openTask(reportId);
    expect(taskId).toBeTruthy();
    expectStepUpRequired(await authInject(app, await supervisor(), "POST", `/api/v1/tasks/${taskId}/action`, { action: "PUBLISH" }));
    expect(await stateOf(reportId)).toBe("APPROVED");
    const ok = await authInject(app, await supervisor(15), "POST", `/api/v1/tasks/${taskId}/action`, { action: "PUBLISH" });
    expect(ok.statusCode, ok.payload).toBe(200);
    expect(await stateOf(reportId)).toBe("PUBLISHED");
  });
});
