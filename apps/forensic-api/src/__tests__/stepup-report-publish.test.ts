// FR-015 WP-5 forensic side (FR-001 R-5 / PC-001): the platform launch token's step-up claims create a single-use
// stepup_session row, and PUBLISH requires and consumes it in the publish transaction.
// FR-015-tests TC-055..TC-059 (TS-FR015-INT-01 forensic PUBLISH -> 403 MFA_REQUIRED clause); FR-001 TC-039 stays green
// in report-publish-validation.test.ts. Keys are generated per run; only the public JWK reaches the app.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  generateTestKeyPair,
  launchClaims,
  publicKeysJson,
  signLaunch,
  type TestKeyPair,
} from "../../../../packages/authz/src/__tests__/helpers";
import { randomUUID } from "node:crypto";
import { hashPassword } from "@puda/api-core";
import { query } from "../db";
import { createReportPublishStepUp } from "../routes/auth.routes";
import { DB_READY } from "../test-db-ready";
import { authInject, buildTestApp, getAuthToken } from "../test-helpers";

const SSO = "/api/v1/auth/platform-sso";

let app: FastifyInstance;
let pair: TestKeyPair;
let examinerToken: string;
let supervisorToken: string;
let supervisorId: string;
let examinerId: string;
// A dedicated SUPERVISOR (same unit as the seeded supervisor1): other suites publish as supervisor1 in parallel, and
// step-up rows are per user, so this file never touches their rows and theirs never satisfy these cases.
const supervisorName = `p06-supervisor-${randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  pair = await generateTestKeyPair();
  vi.stubEnv("PLATFORM_TOKEN_PUBLIC_KEYS", publicKeysJson(pair));
  app = await buildTestApp();
  if (!DB_READY) return;
  const password = `pw-${randomUUID()}`;
  const created = await query(
    `INSERT INTO user_account (username, password_hash, full_name, user_type, unit_id, is_active)
     SELECT $1, $2, $1, 'OFFICER', unit_id, TRUE FROM user_account WHERE username = 'supervisor1' RETURNING user_id`,
    [supervisorName, await hashPassword(password)],
  );
  supervisorId = created.rows[0].user_id;
  await query(`INSERT INTO user_role (user_id, role_id) SELECT $1, role_id FROM role WHERE role_key = 'SUPERVISOR'`, [supervisorId]);
  examinerToken = (await getAuthToken(app, "examiner1", "password"))!;
  supervisorToken = (await getAuthToken(app, supervisorName, password))!;
  expect(supervisorToken).toBeTruthy();
  examinerId = (await query(`SELECT user_id FROM user_account WHERE username = 'examiner1'`)).rows[0].user_id;
});

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

// audit_event is append-only: each test only looks at rows written after it started (DB clock).
let testStartedAt: string;

beforeEach(async () => {
  if (!DB_READY) return;
  await query(`DELETE FROM stepup_session WHERE user_id = $1`, [supervisorId]);
  testStartedAt = (await query(`SELECT clock_timestamp()::text AS t`)).rows[0].t;
});

const stepUpAudit = async (userId: string, action: string) =>
  (
    await query(
      `SELECT entity_type, entity_id, event_type, payload_jsonb FROM audit_event
        WHERE actor_id = $1 AND event_type = $2 AND created_at >= $3::timestamptz ORDER BY created_at`,
      [userId, action, testStartedAt],
    )
  ).rows as Array<{ entity_type: string; entity_id: string; event_type: string; payload_jsonb: Record<string, unknown> }>;

const stepUpRows = async (userId: string) =>
  (
    await query(
      `SELECT action_type, EXTRACT(EPOCH FROM (expires_at - verified_at))::int AS ttl_s FROM stepup_session WHERE user_id = $1`,
      [userId],
    )
  ).rows as Array<{ action_type: string; ttl_s: number }>;

/** Platform launch for the dedicated supervisor carrying the step-up claims (TOTP verified `ageSeconds` ago). */
async function stepUpLaunch(ageSeconds: number, extra: Record<string, unknown> = {}) {
  const nowS = Math.floor(Date.now() / 1000);
  const token = await signLaunch(
    launchClaims({ a: "forensic", u: supervisorName, p: "forensic_analyst", at: nowS - ageSeconds, sa: "report_publish", ...extra }),
    { key: pair.privateKey, kid: pair.kid },
  );
  return app.inject({ method: "POST", url: SSO, payload: { token } });
}

/** case -> report -> SUBMIT (examiner1) -> APPROVE (dedicated supervisor): a report ready to publish. */
async function approvedReport(title: string): Promise<string> {
  const caseRes = await authInject(app, examinerToken, "POST", "/api/v1/cases", {
    title: `${title} case`, caseType: "MOBILE_DEVICE", assignedTo: examinerId,
  });
  expect(caseRes.statusCode, caseRes.payload).toBe(201);
  const caseId = JSON.parse(caseRes.payload).case.case_id;
  const reportRes = await authInject(app, examinerToken, "POST", "/api/v1/reports", { caseId, title });
  expect(reportRes.statusCode, reportRes.payload).toBe(201);
  const reportId = JSON.parse(reportRes.payload).report.report_id;
  for (const [tk, transitionId] of [[examinerToken, "SUBMIT"], [supervisorToken, "APPROVE"]] as const) {
    const res = await authInject(app, tk, "POST", `/api/v1/reports/${reportId}/transition`, { transitionId });
    expect(res.statusCode, `${transitionId}: ${res.payload}`).toBe(200);
  }
  return reportId;
}

const publish = (token: string, reportId: string) =>
  authInject(app, token, "POST", `/api/v1/reports/${reportId}/transition`, { transitionId: "PUBLISH" });

const stateOf = async (reportId: string) =>
  (await query(`SELECT state_id FROM report WHERE report_id = $1`, [reportId])).rows[0].state_id as string;

describe("TC-055 forensic exchange creates the step-up row (onSession)", () => {
  it.skipIf(!DB_READY)("sa=report_publish, at = now − 30 s → one report_publish row expiring after 15 min", async () => {
    const res = await stepUpLaunch(30);
    expect(res.statusCode, res.body).toBe(200);
    expect(await stepUpRows(supervisorId)).toEqual([{ action_type: "report_publish", ttl_s: 900 }]);
    // Audit: one forensic.stepup:create row for that stepup_session, ids only.
    const audit = await stepUpAudit(supervisorId, "forensic.stepup:create");
    expect(audit).toHaveLength(1);
    const sessionId = (await query(`SELECT session_id FROM stepup_session WHERE user_id = $1`, [supervisorId])).rows[0].session_id;
    expect(audit[0].entity_type).toBe("stepup_session");
    expect(audit[0].entity_id).toBe(sessionId);
    expect(audit[0].payload_jsonb).toMatchObject({ outcome: "ALLOWED", action: "report_publish" });
    expect(typeof audit[0].payload_jsonb.jti).toBe("string");
    expect(JSON.stringify(audit[0].payload_jsonb)).not.toMatch(/eyJ/); // no JWS anywhere in the row
  });

  it.skipIf(!DB_READY)("at = now − 400 s → session issued, no row, no audit; logs {event:'stepup_rejected', jti, reason} without the token", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    try {
      const nowS = Math.floor(Date.now() / 1000);
      const claims = launchClaims({ a: "forensic", u: supervisorName, at: nowS - 400, sa: "report_publish" });
      const token = await signLaunch(claims, { key: pair.privateKey, kid: pair.kid });
      const res = await app.inject({ method: "POST", url: SSO, payload: { token } });
      expect(res.statusCode, res.body).toBe(200);
      const rejected = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((l) => l?.event === "stepup_rejected");
      expect(rejected).toEqual([{ event: "stepup_rejected", jti: claims.n, reason: "TOTP_TOO_OLD" }]);
      expect(lines.some((l) => l.includes(token) || l.includes(token.split(".")[2]))).toBe(false);

      // sa without at → rejected with reason AT_MISSING
      // (hook called directly: the exchange route is rate-limited to 10/min per IP for the whole file)
      const noAt = launchClaims({ a: "forensic", u: supervisorName, sa: "report_publish" });
      await createReportPublishStepUp({ user_id: supervisorId }, noAt);
      expect(lines.some((l) => l.includes(`"jti":"${noAt.n}"`) && l.includes("AT_MISSING"))).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(await stepUpRows(supervisorId)).toEqual([]);
    expect(await stepUpAudit(supervisorId, "forensic.stepup:create")).toHaveLength(0);
  });

  it.skipIf(!DB_READY)("a normal launch (no sa / no at) creates no row", async () => {
    const token = await signLaunch(launchClaims({ a: "forensic", u: supervisorName }), { key: pair.privateKey, kid: pair.kid });
    expect((await app.inject({ method: "POST", url: SSO, payload: { token } })).statusCode).toBe(200);
    // at without sa (hook called directly; the exchange route is rate-limited to 10/min per IP)
    await createReportPublishStepUp({ user_id: supervisorId }, launchClaims({ a: "forensic", u: supervisorName, at: Math.floor(Date.now() / 1000) }));
    expect(await stepUpRows(supervisorId)).toEqual([]);
  });

  it.skipIf(!DB_READY)("a replayed step-up token is refused and creates no second row", async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const token = await signLaunch(
      launchClaims({ a: "forensic", u: supervisorName, at: nowS - 5, sa: "report_publish" }),
      { key: pair.privateKey, kid: pair.kid },
    );
    expect((await app.inject({ method: "POST", url: SSO, payload: { token } })).statusCode).toBe(200);
    const replay = await app.inject({ method: "POST", url: SSO, payload: { token } });
    expect(replay.statusCode).toBe(401);
    expect(JSON.parse(replay.body).error).toBe("PLATFORM_SSO_TOKEN_REPLAYED");
    expect(await stepUpRows(supervisorId)).toHaveLength(1);
  });
});

describe("TC-056 publish needs a step-up", () => {
  it.skipIf(!DB_READY)("SUPERVISOR, report ready to publish, no row → 403 MFA_REQUIRED, details.action report_publish; state unchanged", async () => {
    const reportId = await approvedReport("TC-056 report");
    const res = await publish(supervisorToken, reportId);
    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.payload);
    expect(body.error).toBe("MFA_REQUIRED");
    expect(body.details).toEqual({ action: "report_publish" });
    expect(await stateOf(reportId)).toBe("APPROVED");
  });

  it.skipIf(!DB_READY)("another user's step-up row does not count", async () => {
    const reportId = await approvedReport("TC-056b report");
    const other = await query(
      `INSERT INTO stepup_session (user_id, action_type, expires_at) VALUES ($1, 'report_publish', now() + interval '15 minutes')
       RETURNING session_id`,
      [examinerId],
    );
    try {
      const res = await publish(supervisorToken, reportId);
      expect(res.statusCode).toBe(403);
      expect(await stateOf(reportId)).toBe("APPROVED");
    } finally {
      await query(`DELETE FROM stepup_session WHERE session_id = $1`, [other.rows[0].session_id]);
    }
  });

  it.skipIf(!DB_READY)("a step-up row for a different action does not count", async () => {
    const reportId = await approvedReport("TC-056c report");
    await query(
      `INSERT INTO stepup_session (user_id, action_type, expires_at) VALUES ($1, 'data_export', now() + interval '15 minutes')`,
      [supervisorId],
    );
    expect((await publish(supervisorToken, reportId)).statusCode).toBe(403);
  });
});

describe("TC-057 publish with step-up, single use", () => {
  it.skipIf(!DB_READY)("row from the platform launch → 200 PUBLISHED and the row is deleted; publishing another report → 403", async () => {
    const first = await approvedReport("TC-057 report A");
    const second = await approvedReport("TC-057 report B");
    const launch = await stepUpLaunch(20);
    expect(launch.statusCode, launch.body).toBe(200);
    // the session issued by the step-up launch — cookie-only since AM-P05-M2 (no token in the JSON body)
    expect(JSON.parse(launch.body)).not.toHaveProperty("token");
    const ssoToken = decodeURIComponent(String(launch.headers["set-cookie"] ?? "").split(";")[0].replace(/^forensic_auth=/, ""));
    expect(ssoToken).toMatch(/^eyJ/);

    const ok = await publish(ssoToken, first);
    expect(ok.statusCode, ok.payload).toBe(200);
    expect(JSON.parse(ok.payload).newStateId).toBe("PUBLISHED");
    expect(await stateOf(first)).toBe("PUBLISHED");
    expect(await stepUpRows(supervisorId)).toEqual([]);
    // Audit: the consumed step-up is the one the launch created, tied to the published report.
    const created = await stepUpAudit(supervisorId, "forensic.stepup:create");
    const consumed = await stepUpAudit(supervisorId, "forensic.stepup:consume");
    expect(created).toHaveLength(1);
    expect(consumed).toHaveLength(1);
    expect(consumed[0].entity_id).toBe(created[0].entity_id);
    expect(consumed[0].payload_jsonb).toMatchObject({ outcome: "ALLOWED", action: "report_publish", reportId: first, transitionId: "PUBLISH" });

    const again = await publish(ssoToken, second);
    expect(again.statusCode).toBe(403);
    expect(JSON.parse(again.payload).error).toBe("MFA_REQUIRED");
    expect(await stateOf(second)).toBe("APPROVED");
  });

  it.skipIf(!DB_READY)("two concurrent publishes with one row → exactly one PUBLISHED, the other 403", async () => {
    const a = await approvedReport("TC-057 concurrent A");
    const b = await approvedReport("TC-057 concurrent B");
    expect((await stepUpLaunch(10)).statusCode).toBe(200);
    const results = await Promise.all([publish(supervisorToken, a), publish(supervisorToken, b)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 403]);
    expect([await stateOf(a), await stateOf(b)].sort()).toEqual(["APPROVED", "PUBLISHED"]);
    expect(await stepUpRows(supervisorId)).toEqual([]);
  });

  it.skipIf(!DB_READY)("a PUBLISH that fails in the engine rolls back and keeps the row (DRAFT report → 409 INVALID_STATE)", async () => {
    const caseRes = await authInject(app, examinerToken, "POST", "/api/v1/cases", {
      title: "TC-057 draft case", caseType: "MOBILE_DEVICE", assignedTo: examinerId,
    });
    const caseId = JSON.parse(caseRes.payload).case.case_id;
    const draft = JSON.parse((await authInject(app, examinerToken, "POST", "/api/v1/reports", { caseId, title: "TC-057 draft" })).payload).report.report_id;
    expect((await stepUpLaunch(10)).statusCode).toBe(200);
    const res = await publish(supervisorToken, draft);
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.payload).error).toBe("INVALID_STATE");
    expect(await stateOf(draft)).toBe("DRAFT");
    expect(await stepUpRows(supervisorId)).toHaveLength(1);
  });
});

describe("every path to PUBLISHED needs the step-up (P06 security review F-1: task-action route)", () => {
  // An open SUPERVISOR task on the APPROVED report (the engine's taskRequired safety net can leave one; created
  // explicitly here so the generic task-action route is always exercised).
  const openTask = async (reportId: string) =>
    (
      await query(
        `INSERT INTO task (entity_type, entity_id, state_id, role_id, status)
         VALUES ('forensic_report', $1, 'APPROVED', 'SUPERVISOR', 'PENDING') RETURNING task_id`,
        [reportId],
      )
    ).rows[0]?.task_id as string | undefined;

  it.skipIf(!DB_READY)("POST /api/v1/tasks/:id/action PUBLISH without a step-up → 403 MFA_REQUIRED, state unchanged; with one → 200 and the row is consumed", async () => {
    const reportId = await approvedReport("F-1 task-action report");
    const taskId = await openTask(reportId);
    expect(taskId, "APPROVED reports carry an open SUPERVISOR task").toBeTruthy();

    const refused = await authInject(app, supervisorToken, "POST", `/api/v1/tasks/${taskId}/action`, { action: "PUBLISH" });
    expect(refused.statusCode, refused.payload).toBe(403);
    const body = JSON.parse(refused.payload);
    expect(body.error).toBe("MFA_REQUIRED");
    expect(body.details).toEqual({ action: "report_publish" });
    expect(await stateOf(reportId)).toBe("APPROVED");

    expect((await stepUpLaunch(15)).statusCode).toBe(200);
    const ok = await authInject(app, supervisorToken, "POST", `/api/v1/tasks/${taskId}/action`, { action: "PUBLISH" });
    expect(ok.statusCode, ok.payload).toBe(200);
    expect(await stateOf(reportId)).toBe("PUBLISHED");
    expect(await stepUpRows(supervisorId)).toEqual([]);
  });
});

describe("TC-058 other transitions unaffected (FR-001 FX-16)", () => {
  it.skipIf(!DB_READY)("SUBMIT and APPROVE succeed without any step-up row", async () => {
    // approvedReport asserts 200 for SUBMIT (examiner1) and APPROVE (dedicated supervisor) with no stepup_session row for the approver.
    const reportId = await approvedReport("TC-058 report");
    expect(await stateOf(reportId)).toBe("APPROVED");
    expect(await stepUpRows(supervisorId)).toEqual([]);
  });
});

describe("TC-059 expired step-up", () => {
  it.skipIf(!DB_READY)("row with expires_at in the past → 403 MFA_REQUIRED", async () => {
    const reportId = await approvedReport("TC-059 report");
    await query(
      `INSERT INTO stepup_session (user_id, action_type, verified_at, expires_at)
       VALUES ($1, 'report_publish', now() - interval '20 minutes', now() - interval '5 minutes')`,
      [supervisorId],
    );
    const res = await publish(supervisorToken, reportId);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.payload).error).toBe("MFA_REQUIRED");
    expect(await stateOf(reportId)).toBe("APPROVED");
  });
});
