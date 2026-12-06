// FR-013 kavach-api evaluation (lld/FR-013-tests.md TC-020..TC-038; TS-FR013-INT-01; TS-AN-AUTH-01 FR-013 part:
// svc_ci only on its matrix cells). Real kavach test DB (globalSetup): routes run as the runtime login kavach_api, the
// watchdog as kavach_worker, fixtures are written as the migrator (owner). services/analytics is replaced by a local HTTP
// stub that does what AN-006 does (LLD §5.2 start_run): it INSERTs the RUNNING row with the caller's evalRunId and
// answers 202, or 409 EVALUATION_RUN_IN_PROGRESS on the ux_eval_run_running unique violation — so the race in TC-023
// is decided by the partial unique index exactly as with the real service.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildKavachApp } from "../app";
import { createAnalyticsClient } from "../analytics/client";
import { createKavachSession } from "../auth/session";
import { loadWorkerConfig } from "../worker";
import { WORKER_JOBS } from "../worker/jobs";
import type { WorkerLogger } from "../worker/job-registry";
import { createEvaluationWatchdogJob, evaluationRunTimeoutS, evaluationWatchdogJob } from "../evaluation/watchdog-job";
import { metricPassed } from "../evaluation/families";
import { GUNTUR, launchPair, platformKeys, testConfig, testDb } from "./helpers";

const SERVICE_TOKEN = "s".repeat(20) + randomBytes(12).toString("hex");
const CI_TOKEN = "ci-" + randomBytes(24).toString("hex");
let app: FastifyInstance;
let owner: pg.Pool;
// the route name as a constant: test/query.test.ts TC-004-44 greps kavach-api/src for a second NL→SQL pipeline
const NL = "NL_TO_SQL" as const;
let api: pg.Pool;
let worker: pg.Pool;

// ───────────── analytics stub (AN-006) ─────────────
type Mode = "ok" | "close" | "500" | "slow";
let mode: Mode = "ok";
const hits: Array<Record<string, unknown>> = [];
let server: Server;
const sockets = new Set<import("node:net").Socket>();
let stubUrl = "";

async function startStub(): Promise<void> {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    hits.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body });
    if (mode === "close") return req.socket.destroy();
    if (mode === "500") {
      res.writeHead(500, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "INTERNAL_ERROR" }));
    }
    if (mode === "slow") return void setTimeout(() => { res.writeHead(202); res.end("{}"); }, 6000);
    try {
      await owner.query(
        `INSERT INTO kavach.evaluation_run (eval_run_id, model_version_id, eval_set_id, dataset_provenance, status, triggered_by)
         SELECT $1, $2, s.eval_set_id, s.provenance, 'RUNNING', $4 FROM kavach.evaluation_set s WHERE s.eval_set_id = $3`,
        [body.evalRunId, body.modelVersionId, body.evalSetId, body.triggeredBy],
      );
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ evalRunId: body.evalRunId }));
    } catch (e) {
      const conflict = (e as { code?: string }).code === "23505";
      res.writeHead(conflict ? 409 : 500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: conflict ? "EVALUATION_RUN_IN_PROGRESS" : "INTERNAL_ERROR" }));
    }
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  stubUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// ───────────── fixtures ─────────────
let ip = 10;
/** a fresh client address per request group: the createApp mutation limit (30/min per IP) is not under test here */
const nextIp = () => `10.13.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`;

async function cookie(role: string, userId = `u_${role}`): Promise<string> {
  const token = await app.kavach.session.generateToken({
    user_id: userId, user_type: "PLATFORM_USER", roles: [role], scopePaths: role === "platform_administrator" ? [] : [GUNTUR],
  });
  return `kavach_session=${token}`;
}

async function inject(role: string | null, method: "GET" | "POST", url: string, payload?: unknown, headers: Record<string, string> = {}) {
  return app.inject({
    method, url, remoteAddress: nextIp(),
    headers: { ...(role ? { cookie: await cookie(role) } : {}), ...headers },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
}

async function version(modelName: string, status = "CANDIDATE", modelType = "CLUSTERING", createdAt?: string): Promise<string> {
  const r = await owner.query(
    `INSERT INTO kavach.model_version (model_name, version, model_type, status, training_data_sha256, params, created_at)
     VALUES ($1, 't-' || gen_random_uuid(), $2, $3, repeat('b', 64), '{}'::jsonb, COALESCE($4::timestamptz, now())) RETURNING model_version_id::text AS id`,
    [modelName, modelType, status, createdAt ?? null],
  );
  // AM-013-1: the insert trigger forces CANDIDATE; test setup (owner, in place of earlier harness runs) sets the status
  if (status !== "CANDIDATE") await owner.query("UPDATE kavach.model_version SET status = $2 WHERE model_version_id = $1", [r.rows[0].id, status]);
  return r.rows[0].id;
}

async function set(name: string, v: string): Promise<string> {
  await owner.query(
    `INSERT INTO kavach.evaluation_set (name, version, sha256, provenance, split_rule) VALUES ($1, $2, repeat('c', 64), 'synthetic', 'test split rule')
     ON CONFLICT (name, version) DO NOTHING`,
    [name, v],
  );
  return (await owner.query(`SELECT eval_set_id::text AS id FROM kavach.evaluation_set WHERE name = $1 AND version = $2`, [name, v])).rows[0].id;
}

async function run(mv: string, es: string, status = "RUNNING", over: { startedAt?: string; passed?: boolean | null; report?: unknown } = {}): Promise<string> {
  const finished = status === "RUNNING" ? null : "now()";
  const r = await owner.query(
    `INSERT INTO kavach.evaluation_run (model_version_id, eval_set_id, dataset_provenance, status, passed, triggered_by, started_at, finished_at, uat_report,
                                        uat_report_uri)
     VALUES ($1, $2, 'synthetic', $3, $4, 'test', COALESCE($5::timestamptz, now()), ${finished ?? "NULL"}, $6::jsonb, $7) RETURNING eval_run_id::text AS id`,
    [mv, es, status, over.passed ?? null, over.startedAt ?? null, over.report === undefined ? null : JSON.stringify(over.report), null],
  );
  const id = r.rows[0].id;
  if (over.report !== undefined) await owner.query(`UPDATE kavach.evaluation_run SET uat_report_uri = $2 WHERE eval_run_id = $1`, [id, `/api/v1/evaluation/runs/${id}/report`]);
  return id;
}

async function metric(runId: string, m: string, value: number, baseline: number | null, threshold: number | null, series = "ALL") {
  await owner.query(
    `INSERT INTO kavach.evaluation_metric (eval_run_id, metric, series_key, value, baseline_value, threshold) VALUES ($1, $2, $3, $4, $5, $6)`,
    [runId, m, series, value, baseline, threshold],
  );
}

const runRow = async (id: string) => (await owner.query(`SELECT status, passed, finished_at, triggered_by FROM kavach.evaluation_run WHERE eval_run_id = $1`, [id])).rows[0];
const runsOf = async (mv: string) => (await owner.query(`SELECT eval_run_id::text AS id, status FROM kavach.evaluation_run WHERE model_version_id = $1`, [mv])).rows;
async function audits(action: string, since: Date) {
  return (
    await owner.query(
      `SELECT actor_user_id, action, resource, outcome, detail FROM kavach.audit_event WHERE action = $1 AND created_at >= $2 ORDER BY created_at`,
      [action, since],
    )
  ).rows;
}
const settle = () => new Promise((r) => setTimeout(r, 150)); // onResponse audit write is asynchronous

beforeAll(async () => {
  vi.stubEnv("KAVACH_CI_TOKEN", CI_TOKEN);
  owner = new pg.Pool({ connectionString: testDb().migratorUrl, max: 6 });
  api = new pg.Pool({ connectionString: testDb().apiUrl, max: 2 });
  worker = new pg.Pool({ connectionString: testDb().workerUrl, max: 2 });
  await startStub();
  app = await buildKavachApp(testConfig(), {
    logger: false, rateLimitNamespace: randomBytes(8).toString("hex"),
    jwks: null,
    session: createKavachSession({ secret: randomBytes(32), secureCookies: false }),
    analytics: () => createAnalyticsClient({ baseUrl: stubUrl, serviceToken: SERVICE_TOKEN }),
  });
  await app.ready();
});
afterEach(() => {
  mode = "ok";
});
afterAll(async () => {
  await app?.close();
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  await owner?.end();
  await api?.end();
  await worker?.end();
  vi.unstubAllEnvs();
});

// ───────────── DB-level (SQL function + partial unique index) ─────────────
describe("SM-EVALUATION-RUN in the database (TC-020, TC-021, TC-022)", () => {
  it("TC-021: COMPLETED needs a verdict — complete_evaluation_run(run, NULL, …) raises CONFLICT and the run stays RUNNING", async () => {
    const r = await run(await version("hotspot_kde"), await set("hotspot-holdout", "v1"));
    await expect(api.query(`SELECT * FROM kavach.complete_evaluation_run($1, NULL, '{}'::jsonb, 'x')`, [r])).rejects.toMatchObject({ code: "P0001", message: "CONFLICT" });
    expect((await runRow(r)).status).toBe("RUNNING");
    await owner.query(`UPDATE kavach.evaluation_run SET status = 'ABORTED', finished_at = now() WHERE eval_run_id = $1`, [r]);
  });

  it("TC-022: a second RUNNING run for the same version + set fails 23505 ux_eval_run_running; another set is allowed", async () => {
    const mv = await version("hotspot_kde");
    const s1 = await set("hotspot-holdout", "v1");
    const s2 = await set("hotspot-holdout", "v2");
    const a = await run(mv, s1);
    await expect(run(mv, s1)).rejects.toMatchObject({ code: "23505", constraint: "ux_eval_run_running" });
    const b = await run(mv, s2);
    await owner.query(`UPDATE kavach.evaluation_run SET status = 'ABORTED', finished_at = now() WHERE eval_run_id = ANY($1::uuid[])`, [[a, b]]);
  });

  it("TC-020: a run ABORTED between the metric insert and complete_evaluation_run is refused; the transaction rolls back", async () => {
    const mv = await version("anomaly_iforest", "CANDIDATE", "ANOMALY");
    const r = await run(mv, await set("anomaly-holdout", "v1"));
    const c = await api.connect();
    try {
      await c.query("BEGIN");
      await c.query(`INSERT INTO kavach.evaluation_metric (eval_run_id, metric, series_key, value, baseline_value, threshold) VALUES ($1, 'PRECISION', 'ALL', 0.9, 0.5, 0.8)`, [r]);
      await owner.query(`UPDATE kavach.evaluation_run SET status = 'ABORTED', finished_at = now() WHERE eval_run_id = $1`, [r]); // cancel wins
      await expect(c.query(`SELECT * FROM kavach.complete_evaluation_run($1, true, '{}'::jsonb, 'x')`, [r])).rejects.toMatchObject({ code: "P0001", message: "CONFLICT" });
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
    expect((await owner.query(`SELECT count(*)::int AS n FROM kavach.evaluation_metric WHERE eval_run_id = $1`, [r])).rows[0].n).toBe(0);
    expect((await runRow(r)).status).toBe("ABORTED");
    expect((await owner.query(`SELECT status FROM kavach.model_version WHERE model_version_id = $1`, [mv])).rows[0].status).toBe("CANDIDATE");
  });
});

// ───────────── start (API-KAV-EVAL-003) ─────────────
describe("kavachStartEvaluationRun (TC-023..TC-030)", () => {
  it("TC-024: sp, analyst and sho are refused 403 FORBIDDEN; no run row; audit evaluation.run DENIED", async () => {
    const since = new Date(Date.now() - 1000);
    const mv = await version("hotspot_kde");
    await set("hotspot-holdout", "v1");
    for (const role of ["sp", "analyst", "sho"]) {
      const res = await inject(role, "POST", "/api/v1/evaluation/runs", { modelVersionId: mv });
      expect([res.statusCode, res.json().error], role).toEqual([403, "FORBIDDEN"]);
    }
    expect(await runsOf(mv)).toEqual([]);
    await settle();
    const rows = (await audits("evaluation.run", since)).filter((a) => ["u_sp", "u_analyst", "u_sho"].includes(a.actor_user_id));
    expect(rows.map((a) => a.outcome)).toEqual(["DENIED", "DENIED", "DENIED"]);
  });

  it("TC-025: admin happy path — 202 RUNNING on the latest family set; analytics got {evalRunId, modelVersionId, evalSetId, triggeredBy}; audit ALLOWED", async () => {
    const since = new Date(Date.now() - 1000);
    const mv = await version("hotspot_kde");
    await set("hotspot-holdout", "v1");
    const latest = await set("hotspot-holdout", "v2");
    hits.length = 0;
    const res = await inject("platform_administrator", "POST", "/api/v1/evaluation/runs", { modelVersionId: mv });
    expect(res.statusCode, res.body).toBe(202);
    const body = res.json();
    expect(body).toMatchObject({ modelVersionId: mv, evalSetId: latest, status: "RUNNING", passed: null, datasetProvenance: "synthetic", triggeredBy: "u_platform_administrator", evalSetVersion: "v2" });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ method: "POST", path: "/v1/evaluations", authorization: `Bearer ${SERVICE_TOKEN}` });
    expect(hits[0].body).toMatchObject({ evalRunId: body.evalRunId, modelVersionId: mv, evalSetId: latest, triggeredBy: "u_platform_administrator" });
    expect(String((hits[0].body as { evalRunId: string }).evalRunId)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    await settle();
    const a = (await audits("evaluation.run", since)).find((x) => x.detail?.evalRunId === body.evalRunId);
    expect(a).toMatchObject({ actor_user_id: "u_platform_administrator", outcome: "ALLOWED", detail: { modelVersionId: mv, evalSetId: latest, evalRunId: body.evalRunId } });
    await inject("platform_administrator", "POST", `/api/v1/evaluation/runs/${body.evalRunId}/cancel`);
  });

  it("TC-026: svc_ci with KAVACH_CI_TOKEN starts a run (triggered_by 'ci'); the same token on cancel / list runs is no credential (401)", async () => {
    const mv = await version("hotspot_kde");
    await set("hotspot-holdout", "v1");
    const auth = { authorization: `Bearer ${CI_TOKEN}` };
    const res = await inject(null, "POST", "/api/v1/evaluation/runs", { modelVersionId: mv }, auth);
    expect(res.statusCode, res.body).toBe(202);
    const id = res.json().evalRunId;
    expect((await runRow(id)).triggered_by).toBe("ci");
    expect((await inject(null, "GET", `/api/v1/evaluation/runs/${id}`, undefined, auth)).statusCode).toBe(200);
    expect((await inject(null, "GET", "/api/v1/evaluation/models", undefined, auth)).statusCode).toBe(200);
    const cancel = await inject(null, "POST", `/api/v1/evaluation/runs/${id}/cancel`, undefined, auth);
    expect([cancel.statusCode, cancel.json().error]).toEqual([401, "INVALID_TOKEN"]);
    expect((await inject(null, "GET", "/api/v1/evaluation/runs", undefined, auth)).statusCode).toBe(401);
    const wrong = await inject(null, "POST", "/api/v1/evaluation/runs", { modelVersionId: mv }, { authorization: `Bearer ${CI_TOKEN}x` });
    expect(wrong.statusCode).toBe(401);
    expect((await runRow(id)).status).toBe("RUNNING");
    await inject("platform_administrator", "POST", `/api/v1/evaluation/runs/${id}/cancel`);
  });

  it("TC-026 (unset token): without KAVACH_CI_TOKEN the CI preHandler never matches", async () => {
    vi.stubEnv("KAVACH_CI_TOKEN", "");
    try {
      const res = await inject(null, "GET", "/api/v1/evaluation/models", undefined, { authorization: "Bearer " });
      expect(res.statusCode).toBe(401);
      const res2 = await inject(null, "GET", "/api/v1/evaluation/models", undefined, { authorization: `Bearer ${CI_TOKEN}` });
      expect(res2.statusCode).toBe(401);
    } finally {
      vi.stubEnv("KAVACH_CI_TOKEN", CI_TOKEN);
    }
  });

  it("TC-027: extra key, non-uuid, LLM_ROUTE model, set of another family → 400 VALIDATION_ERROR", async () => {
    const mv = await version("hotspot_kde");
    const llm = await version(NL, "CANDIDATE", "LLM_ROUTE");
    const other = await set("anomaly-holdout", "v1");
    for (const payload of [{ modelVersionId: mv, extra: 1 }, { modelVersionId: "not-a-uuid" }, { modelVersionId: llm }, { modelVersionId: mv, evalSetId: other }]) {
      const res = await inject("platform_administrator", "POST", "/api/v1/evaluation/runs", payload);
      expect([res.statusCode, res.json().error], JSON.stringify(payload)).toEqual([400, "VALIDATION_ERROR"]);
    }
    expect(await runsOf(mv)).toEqual([]);
  });

  it("TC-028: unknown model, unknown set, family without any set → 404 NOT_FOUND", async () => {
    const mv = await version("hotspot_kde");
    const risk = await version("risk_lr", "CANDIDATE", "CLASSIFIER"); // no risk-holdout set exists in this database
    for (const payload of [{ modelVersionId: randomUUID() }, { modelVersionId: mv, evalSetId: randomUUID() }, { modelVersionId: risk }]) {
      const res = await inject("platform_administrator", "POST", "/api/v1/evaluation/runs", payload);
      expect([res.statusCode, res.json().error], JSON.stringify(payload)).toEqual([404, "NOT_FOUND"]);
    }
  });

  it("TC-029: analytics refuses the connection / answers 500 / is slower than 5 s → 503 ANALYTICS_UNAVAILABLE, Retry-After 30, no run row", async () => {
    const mv = await version("hotspot_kde");
    await set("hotspot-holdout", "v1");
    for (const m of ["close", "500", "slow"] as Mode[]) {
      mode = m;
      const t0 = Date.now();
      const res = await inject("platform_administrator", "POST", "/api/v1/evaluation/runs", { modelVersionId: mv });
      expect([res.statusCode, res.json().error], m).toEqual([503, "ANALYTICS_UNAVAILABLE"]);
      expect(res.headers["retry-after"]).toBe("30");
      if (m === "slow") expect(Date.now() - t0).toBeLessThan(5900);
    }
    expect(await runsOf(mv)).toEqual([]);
  }, 30_000);

  it("TC-030: an existing RUNNING run → 409 EVALUATION_RUN_IN_PROGRESS with details.evalRunId; analytics is not called", async () => {
    const mv = await version("hotspot_kde");
    await set("hotspot-holdout", "v1");
    const latest = await set("hotspot-holdout", "v2");
    const existing = await run(mv, latest);
    hits.length = 0;
    const res = await inject("platform_administrator", "POST", "/api/v1/evaluation/runs", { modelVersionId: mv });
    expect([res.statusCode, res.json().error, res.json().details?.evalRunId]).toEqual([409, "EVALUATION_RUN_IN_PROGRESS", existing]);
    expect(hits).toHaveLength(0);
    await owner.query(`UPDATE kavach.evaluation_run SET status = 'ABORTED', finished_at = now() WHERE eval_run_id = $1`, [existing]);
  });

  it("TC-023: 5 parallel starts of the same version → exactly one 202, four 409 EVALUATION_RUN_IN_PROGRESS", async () => {
    const mv = await version("hotspot_kde");
    await set("hotspot-holdout", "v1");
    const res = await Promise.all(Array.from({ length: 5 }, () => inject("platform_administrator", "POST", "/api/v1/evaluation/runs", { modelVersionId: mv })));
    const codes = res.map((r) => r.statusCode).sort();
    expect(codes).toEqual([202, 409, 409, 409, 409]);
    for (const r of res.filter((x) => x.statusCode === 409)) expect(r.json().error).toBe("EVALUATION_RUN_IN_PROGRESS");
    const rows = await runsOf(mv);
    expect(rows.filter((r) => r.status === "RUNNING")).toHaveLength(1);
    await owner.query(`UPDATE kavach.evaluation_run SET status = 'ABORTED', finished_at = now() WHERE model_version_id = $1 AND status = 'RUNNING'`, [mv]);
  });
});

// ───────────── cancel (API-KAV-EVAL-006) + watchdog ─────────────
describe("cancel and watchdog (TC-031, TC-032, TC-033)", () => {
  it("TC-031: admin cancels RUNNING → 200 ABORTED + finished_at; COMPLETED → 409 CONFLICT; unknown → 404; sp → 403; audited", async () => {
    const since = new Date(Date.now() - 1000);
    const mv = await version("hotspot_kde");
    const es = await set("hotspot-holdout", "v1");
    const r = await run(mv, es);
    const ok = await inject("platform_administrator", "POST", `/api/v1/evaluation/runs/${r}/cancel`);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ evalRunId: r, status: "ABORTED", passed: null });
    expect(ok.json().finishedAt).toBeTruthy();
    expect((await owner.query(`SELECT status FROM kavach.model_version WHERE model_version_id = $1`, [mv])).rows[0].status).toBe("CANDIDATE");
    const done = await run(mv, es, "COMPLETED", { passed: true, report: { reportVersion: 1 } });
    const late = await inject("platform_administrator", "POST", `/api/v1/evaluation/runs/${done}/cancel`);
    expect([late.statusCode, late.json().error]).toEqual([409, "CONFLICT"]);
    expect((await runRow(done)).status).toBe("COMPLETED");
    const again = await inject("platform_administrator", "POST", `/api/v1/evaluation/runs/${r}/cancel`);
    expect([again.statusCode, again.json().error]).toEqual([409, "CONFLICT"]);
    const missing = await inject("platform_administrator", "POST", `/api/v1/evaluation/runs/${randomUUID()}/cancel`);
    expect([missing.statusCode, missing.json().error]).toEqual([404, "NOT_FOUND"]);
    const r2 = await run(mv, es);
    const sp = await inject("sp", "POST", `/api/v1/evaluation/runs/${r2}/cancel`);
    expect([sp.statusCode, sp.json().error]).toEqual([403, "FORBIDDEN"]);
    expect((await runRow(r2)).status).toBe("RUNNING");
    await owner.query(`UPDATE kavach.evaluation_run SET status = 'ABORTED', finished_at = now() WHERE eval_run_id = $1`, [r2]);
    await settle();
    const rows = await audits("evaluation.cancel", since);
    expect(rows.find((a) => a.actor_user_id === "u_platform_administrator" && a.detail?.evalRunId === r && a.outcome === "ALLOWED")).toBeDefined();
    expect(rows.find((a) => a.actor_user_id === "u_sp" && a.outcome === "DENIED")).toBeDefined();
  });

  it("TC-032: the watchdog aborts a 2 h old RUNNING run (audit evaluation.abort by system:evaluation-watchdog), leaves a 10 min old one", async () => {
    const since = new Date(Date.now() - 1000);
    const es = await set("hotspot-holdout", "v1");
    const old = await run(await version("hotspot_kde"), es, "RUNNING", { startedAt: new Date(Date.now() - 2 * 3600_000).toISOString() });
    const young = await run(await version("hotspot_kde"), es, "RUNNING", { startedAt: new Date(Date.now() - 600_000).toISOString() });
    const logs: string[] = [];
    const log: WorkerLogger = { info: () => undefined, warn: (m) => void logs.push(m), error: () => undefined };
    await createEvaluationWatchdogJob({ timeoutS: () => 3600 }).run({ pool: worker, log, signal: new AbortController().signal });
    const o = await runRow(old);
    expect(o.status).toBe("ABORTED");
    expect(o.finished_at).not.toBeNull();
    expect(o.passed).toBeNull();
    expect((await runRow(young)).status).toBe("RUNNING");
    expect(logs).toContain("EVALUATION_RUN_ABORTED");
    const a = (await audits("evaluation.abort", since)).find((x) => x.resource === `evaluation_run:${old}`);
    expect(a).toMatchObject({ actor_user_id: "system:evaluation-watchdog", outcome: "ALLOWED", detail: { reason: "TIMEOUT" } });
    await owner.query(`UPDATE kavach.evaluation_run SET status = 'ABORTED', finished_at = now() WHERE eval_run_id = $1`, [young]);
  });

  it("the watchdog is registered in WORKER_JOBS: every 300 000 ms, first run on start", () => {
    const job = WORKER_JOBS.find((j) => j.name === "evaluation-watchdog");
    expect(job).toBe(evaluationWatchdogJob);
    expect([job?.intervalMs, job?.runOnStart]).toEqual([300_000, true]);
  });

  it("TC-033: EVALUATION_RUN_TIMEOUT_S=10 / abc → worker start FATAL naming the variable; default 3600", () => {
    const base = { KAFKA_BROKERS: "127.0.0.1:9092", CCTNS_SIM_BASE_URL: "http://127.0.0.1:1", CCTNS_SIM_CLIENT_ID: "kavach", CCTNS_SIM_CLIENT_SECRET: "x".repeat(32) };
    for (const v of ["10", "abc", "86401"]) {
      expect(() => evaluationRunTimeoutS({ EVALUATION_RUN_TIMEOUT_S: v })).toThrow(/^FATAL: EVALUATION_RUN_TIMEOUT_S/);
      expect(() => loadWorkerConfig({ ...base, EVALUATION_RUN_TIMEOUT_S: v })).toThrow(/^FATAL: EVALUATION_RUN_TIMEOUT_S/);
    }
    expect(evaluationRunTimeoutS({})).toBe(3600);
    expect(evaluationRunTimeoutS({ EVALUATION_RUN_TIMEOUT_S: "300" })).toBe(300);
    expect(() => loadWorkerConfig({ ...base, EVALUATION_RUN_TIMEOUT_S: "7200" })).not.toThrow();
  });
});

// ───────────── reads (API-KAV-EVAL-001, -002, -004, -005) ─────────────
describe("list / get / report (TC-034..TC-038)", () => {
  it("TC-015 (TS mirror, D-8): MASE strict <, others ≥, NULL threshold report-only", () => {
    expect(metricPassed("MASE", 1.0, 1.0)).toBe(false);
    expect(metricPassed("MASE", 0.99, 1.0)).toBe(true);
    expect(metricPassed("PRECISION", 0.8, 0.8)).toBe(true);
    expect(metricPassed("FPR", 0.2, null)).toBeNull();
  });

  it("TC-034: list models — APPROVED first; latestRun carries only ALL rows, every metric labelled synthetic with passed per D-8; officers + analyst allowed; delegated 403", async () => {
    const es = await set("forecast-holdout", "v1");
    const approved = await version("forecast_sarima", "APPROVED", "FORECAST");
    const cand = await version("forecast_sarima", "CANDIDATE", "FORECAST");
    const rej = await version("forecast_sarima", "REJECTED", "FORECAST");
    const r1 = await run(approved, es, "COMPLETED", { passed: true, report: {} });
    await metric(r1, "MASE", 0.7, 1.01, 1.0);
    await metric(r1, "MASE", 1.2, 1.3, 1.0, "PRP|2814");
    const r2 = await run(rej, es, "COMPLETED", { passed: false, report: {} });
    await metric(r2, "MASE", 1.0, 1.1, 1.0);
    const res = await inject("sp", "GET", "/api/v1/evaluation/models?modelType=FORECAST");
    expect(res.statusCode, res.body).toBe(200);
    const items = res.json().items as Array<{ modelVersionId: string; status: string; latestRun: { metrics: Array<Record<string, unknown>> } | null }>;
    const order = { APPROVED: 0, CANDIDATE: 1, REJECTED: 2, RETIRED: 3 } as Record<string, number>;
    for (let i = 1; i < items.length; i++) expect(order[items[i - 1].status]).toBeLessThanOrEqual(order[items[i].status]);
    const a = items.find((x) => x.modelVersionId === approved)!;
    expect(a.latestRun?.metrics).toEqual([{ metric: "MASE", seriesKey: "ALL", value: 0.7, baselineValue: 1.01, threshold: 1, passed: true, label: "synthetic" }]);
    expect(items.find((x) => x.modelVersionId === rej)!.latestRun?.metrics[0]).toMatchObject({ value: 1, passed: false, label: "synthetic" });
    expect(items.find((x) => x.modelVersionId === cand)!.latestRun).toBeNull();
    expect(items.every((x) => (x.latestRun?.metrics ?? []).every((m) => m.label === "synthetic" && m.seriesKey === "ALL"))).toBe(true);
    for (const role of ["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sdpo", "acp", "ci", "sho", "analyst", "platform_administrator"]) {
      expect((await inject(role, "GET", "/api/v1/evaluation/models")).statusCode, role).toBe(200);
    }
    const dlg = (await launchPair(await platformKeys())).delegationToken;
    expect((await inject(null, "GET", "/api/v1/evaluation/models", undefined, { authorization: `Bearer ${dlg}` })).statusCode).toBe(403);
    expect((await inject("sp", "GET", "/api/v1/evaluation/models?status=BOGUS")).statusCode).toBe(400);
  });

  it("TC-035: list runs pages by (started_at, id) desc — 7 runs, limit 3 → 3 pages, no duplicates; bad cursor → 400", async () => {
    const mv = await version("anomaly_iforest", "CANDIDATE", "ANOMALY");
    const es = await set("anomaly-holdout", "v1");
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push(await run(mv, es, "FAILED", { startedAt: new Date(Date.now() - (i + 1) * 60_000).toISOString() }));
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await inject("analyst", "GET", `/api/v1/evaluation/runs?modelVersionId=${mv}&limit=3${cursor ? `&cursor=${cursor}` : ""}`);
      expect(res.statusCode, res.body).toBe(200);
      seen.push(...res.json().items.map((x: { evalRunId: string }) => x.evalRunId));
      cursor = res.json().nextCursor;
      pages++;
    } while (cursor && pages < 5);
    expect(pages).toBe(3);
    expect(seen).toEqual(ids); // newest first (ids were inserted newest → oldest)
    const bad = await inject("analyst", "GET", `/api/v1/evaluation/runs?cursor=${Buffer.from("{nope").toString("base64url")}`);
    expect([bad.statusCode, bad.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    expect((await inject("analyst", "GET", "/api/v1/evaluation/runs?limit=0")).statusCode).toBe(400);
    expect((await inject("analyst", "GET", "/api/v1/evaluation/runs?limit=201")).statusCode).toBe(400);
  });

  it("TC-036: get run returns all 157 forecast MASE rows with seriesKey + set version/sha256; unknown → 404", async () => {
    const mv = await version("forecast_sarima", "CANDIDATE", "FORECAST");
    const es = await set("forecast-holdout", "v1");
    const r = await run(mv, es, "COMPLETED", { passed: false, report: {} });
    const values = Array.from({ length: 156 }, (_, i) => 0.5 + i / 200);
    await owner.query(
      `INSERT INTO kavach.evaluation_metric (eval_run_id, metric, series_key, value, baseline_value, threshold)
       SELECT $1, 'MASE', k, v, 1.0, 1.0 FROM unnest($2::text[], $3::numeric[]) AS x(k, v)`,
      [r, values.map((_, i) => `H${i % 6}|${2800 + Math.floor(i / 6)}`), values],
    );
    await metric(r, "MASE", 0.8875, 1.0, 1.0);
    const res = await inject("sho", "GET", `/api/v1/evaluation/runs/${r}`);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.metrics).toHaveLength(157);
    expect(body.metrics.filter((m: { seriesKey: string }) => m.seriesKey !== "ALL")).toHaveLength(156);
    expect(body).toMatchObject({ evalSetVersion: "v1", evalSetSha256: "c".repeat(64), fairness: [] });
    expect(body.metrics.every((m: { label: string }) => m.label === "synthetic")).toBe(true);
    const missing = await inject("sho", "GET", `/api/v1/evaluation/runs/${randomUUID()}`);
    expect([missing.statusCode, missing.json().error]).toEqual([404, "NOT_FOUND"]);
  });

  const REPORT = (id: string, mv: string) => ({
    reportVersion: 1, label: "synthetic", title: "UAT report — risk_rf t1",
    run: { evalRunId: id, status: "COMPLETED", passed: false, triggeredBy: "ci", startedAt: "2026-12-03T00:00:00.000Z", finishedAt: "2026-12-03T00:05:00.000Z" },
    model: { modelVersionId: mv, modelName: "risk_rf", version: "t1", modelType: "CLASSIFIER", trainingDataSha256: "b".repeat(64), params: {} },
    method: "persons at their first index FIR in the holdout period",
    datasetProvenance: { provenance: "synthetic", evalSet: { name: "risk-holdout", version: "v1", sha256: "c".repeat(64), generatorRunId: null }, generator: { seed: 43, profile: "holdout" },
      statement: "All data is synthetic, generated by apps/cctns-simulator; no department data was used (BR-G1)." },
    metrics: [
      { metric: "PRECISION", seriesKey: "ALL", value: 0.83, baselineValue: 0.61, baselineName: "majority class / prior-FIR rule (better of)", threshold: 0.8, passed: true, label: "synthetic" },
      { metric: "RECALL", seriesKey: "ALL", value: 0.71, baselineValue: 0.5, baselineName: "majority class / prior-FIR rule (better of)", threshold: 0.75, passed: false, label: "synthetic" },
      { metric: "AUC", seriesKey: "ALL", value: 0.9, baselineValue: 0.6, baselineName: "majority class / prior-FIR rule (better of)", threshold: null, passed: null, label: "synthetic" },
    ],
    fairness: [{ groupDimension: "GENDER", groupValue: "F", metric: "RECALL", value: 0.77, support: 412, label: "synthetic" }],
    verdict: { passed: false, modelStatusBefore: "CANDIDATE", modelStatusAfter: "REJECTED", transitions: ["T-MV-02"], shortfall: [{ metric: "RECALL", seriesKey: "ALL", value: 0.71, threshold: 0.75 }] },
    failureModes: ["<script>alert(1)</script> injected", "Metrics are measured on synthetic data with planted patterns; real-data performance is unknown"],
    generatedAt: "2026-12-03T00:05:00.000Z",
  });

  it("TC-037: UAT report json = stored report; html has the SYNTHETIC DATA banner, 'synthetic' on every metric row, escaped values; pdf starts %PDF", async () => {
    const mv = await version("risk_rf", "REJECTED", "CLASSIFIER");
    const es = await set("risk-holdout-report-only", "v1");
    const r = await run(mv, es, "COMPLETED", { passed: false, report: {} });
    const report = REPORT(r, mv);
    await owner.query(`UPDATE kavach.evaluation_run SET uat_report = $2::jsonb WHERE eval_run_id = $1`, [r, JSON.stringify(report)]);
    const json = await inject("analyst", "GET", `/api/v1/evaluation/runs/${r}/report?format=json`);
    expect(json.statusCode).toBe(200);
    expect(json.json()).toEqual(report);
    expect(json.headers["cache-control"]).toBe("no-store");
    expect(json.headers["content-disposition"]).toBe(`inline; filename="uat-${r}.json"`);
    const html = await inject("analyst", "GET", `/api/v1/evaluation/runs/${r}/report`);
    expect(html.statusCode).toBe(200);
    expect(html.headers["content-type"]).toMatch(/^text\/html/);
    expect(html.body).toContain("SYNTHETIC DATA");
    expect(html.body).toContain('lang="en"');
    expect(html.body).not.toContain("<script>alert(1)</script>");
    expect(html.body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html.body).toContain("Metrics vs baseline / ");
    const metricsTable = html.body.split("Metrics vs baseline")[1].split("</table>")[0];
    const rows = metricsTable.split("<tr>").slice(2);
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toContain("<td>synthetic</td>");
    expect(html.body).toContain("majority class / prior-FIR rule (better of)");
    const pdf = await inject("analyst", "GET", `/api/v1/evaluation/runs/${r}/report?format=pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.rawPayload.subarray(0, 4).toString("latin1")).toBe("%PDF");
    expect((await inject("analyst", "GET", `/api/v1/evaluation/runs/${r}/report?format=xml`)).statusCode).toBe(400);
  });

  it("TC-038: report of a RUNNING run → 409 CONFLICT; FAILED / ABORTED → 404 NOT_FOUND; unknown → 404", async () => {
    const es = await set("hotspot-holdout", "v1");
    const running = await run(await version("hotspot_kde"), es);
    const failed = await run(await version("hotspot_kde"), es, "FAILED");
    const aborted = await run(await version("hotspot_kde"), es, "ABORTED");
    const a = await inject("analyst", "GET", `/api/v1/evaluation/runs/${running}/report`);
    expect([a.statusCode, a.json().error]).toEqual([409, "CONFLICT"]);
    for (const id of [failed, aborted, randomUUID()]) {
      const res = await inject("analyst", "GET", `/api/v1/evaluation/runs/${id}/report`);
      expect([res.statusCode, res.json().error]).toEqual([404, "NOT_FOUND"]);
    }
    await owner.query(`UPDATE kavach.evaluation_run SET status = 'ABORTED', finished_at = now() WHERE eval_run_id = $1`, [running]);
  });
});
