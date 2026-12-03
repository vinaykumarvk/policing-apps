// TS-AN-AUTH-01 (kavach-api part; auth-matrix SR-SERVICE-SCOPE, AUTH-AN-001..004; INT-ANALYTICS failure rule):
//  - every call carries Authorization: Bearer <ANALYTICS_SERVICE_TOKEN> and the audit context (actingUserId, scopePaths);
//  - an officer request whose path lies outside the verified caller scope is refused with OUT_OF_SCOPE before any call;
//  - connect error / timeout / 5xx → ANALYTICS_UNAVAILABLE (UPSTREAM_DOWN); analytics' NO_APPROVED_MODEL passes through;
//  - every AN-004 call writes an analytics.risk_score audit_event (the only caller is the risk-scoring job).
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AnalyticsError, analyticsClientFromEnv, createAnalyticsClient, type AnalyticsCaller } from "../analytics/client";
import { RISK_AUDIT_ACTION, createRiskScoringJob } from "../analytics/risk-raise";
import type { WorkerLogger } from "../worker/job-registry";
import { testDb } from "./helpers";
import { startAnalyticsStub, type AnalyticsStub } from "./helpers/analytics-stub";

const TOKEN = randomBytes(24).toString("hex");
let stub: AnalyticsStub;
const officer: AnalyticsCaller = { kind: "officer", userId: "sdpo_gnt1", scopePaths: ["ap.rng_guntur.dst_2814.sdv_01"] };
const stateOfficer: AnalyticsCaller = { kind: "officer", userId: "dgp", scopePaths: ["ap"] };
const system: AnalyticsCaller = { kind: "system", actor: "system:kavach-worker" };
const W = { windowFrom: "2026-11-01T00:00:00Z", windowTo: "2026-11-29T00:00:00Z", method: "DBSCAN" as const };

async function refused(p: Promise<unknown>, code: string, status: number, reason?: string) {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(AnalyticsError);
  expect([(e as AnalyticsError).code, (e as AnalyticsError).statusCode]).toEqual([code, status]);
  if (reason) expect((e as AnalyticsError).reason).toBe(reason);
}

beforeAll(async () => {
  stub = await startAnalyticsStub();
});
afterAll(async () => {
  await stub?.close();
});
beforeEach(() => {
  stub.hits.length = 0;
  stub.answer = () => ({ status: 200, body: { modelVersionId: "m", resultIds: [], computedAt: "t", series: 1, flagged: 0, threshold: 0.5, scores: [] } });
});

const client = () => createAnalyticsClient({ baseUrl: stub.url, serviceToken: TOKEN });

describe("service authentication (AUTH-AN-*)", () => {
  it("every operation sends the bearer service token and the audit context", async () => {
    const c = client();
    await c.computeHotspots(officer, { areaPath: "ap.rng_guntur.dst_2814.sdv_01", ...W });
    await c.computeTrends(stateOfficer, {});
    await c.computeAnomalies(system, {});
    await c.riskScore(system, { nodePath: "ap" });
    expect(stub.hits.map((h) => [h.method, h.path])).toEqual([
      ["POST", "/v1/hotspots/compute"], ["POST", "/v1/trends/compute"], ["POST", "/v1/anomalies/compute"], ["POST", "/v1/risk/score"],
    ]);
    expect(stub.hits.every((h) => h.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(stub.hits[0].body).toMatchObject({ areaPath: "ap.rng_guntur.dst_2814.sdv_01", actingUserId: "sdpo_gnt1", scopePaths: ["ap.rng_guntur.dst_2814.sdv_01"] });
    expect(stub.hits[3].body).toEqual({ nodePath: "ap", actingUserId: "system:kavach-worker", scopePaths: ["ap"] });
  });

  it("refuses a short or missing service token and a non-http URL at construction", () => {
    expect(() => createAnalyticsClient({ baseUrl: stub.url, serviceToken: "short" })).toThrow(/ANALYTICS_SERVICE_TOKEN/);
    expect(() => createAnalyticsClient({ baseUrl: "file:///etc", serviceToken: TOKEN })).toThrow(/ANALYTICS_URL/);
    expect(analyticsClientFromEnv({ ANALYTICS_URL: stub.url } as NodeJS.ProcessEnv)).toBeNull();
    expect(analyticsClientFromEnv({ ANALYTICS_URL: stub.url, ANALYTICS_SERVICE_TOKEN: TOKEN } as NodeJS.ProcessEnv)).not.toBeNull();
  });

  it("analytics answering 401 (token mismatch) surfaces as ANALYTICS_UNAVAILABLE, never as an auth error to the user", async () => {
    stub.answer = () => ({ status: 401, body: { error: "AUTHENTICATION_REQUIRED", message: "x", statusCode: 401 } });
    await refused(client().computeTrends(stateOfficer, {}), "ANALYTICS_UNAVAILABLE", 503, "UPSTREAM_DOWN");
  });
});

describe("SR-SERVICE-SCOPE: only server-verified scope paths are forwarded", () => {
  it("areaPath / nodePath / districtPath outside the caller scope → OUT_OF_SCOPE before any analytics call", async () => {
    const c = client();
    await refused(c.computeHotspots(officer, { areaPath: "ap.rng_eluru.dst_2812", ...W }), "OUT_OF_SCOPE", 403);
    await refused(c.computeHotspots(officer, { areaPath: "ap.rng_guntur.dst_2814.sdv_011", ...W }), "OUT_OF_SCOPE", 403); // prefix trick
    await refused(c.computeHotspots(officer, { areaPath: "ap.rng_guntur", ...W }), "OUT_OF_SCOPE", 403); // above the posting
    await refused(c.riskScore(officer, { nodePath: "ap" }), "OUT_OF_SCOPE", 403);
    await refused(c.computeTrends(officer, {}), "OUT_OF_SCOPE", 403); // state level needs an `ap` scope
    await refused(c.computeAnomalies(officer, {}), "OUT_OF_SCOPE", 403);
    await refused(c.computeTrends({ kind: "officer", userId: "x", scopePaths: [] }, { districtPath: "ap.rng_guntur.dst_2814" }), "OUT_OF_SCOPE", 403);
    await refused(c.computeHotspots(officer, { areaPath: "ap.rng_guntur.dst_2814.sdv_01'; --", ...W }), "VALIDATION_ERROR", 400);
    expect(stub.hits).toHaveLength(0);
    await c.computeHotspots(officer, { areaPath: "ap.rng_guntur.dst_2814.sdv_01.cir_01", ...W });
    expect(stub.hits).toHaveLength(1);
  });
});

describe("AN-005 computeRecommendations (FR-014, AUTH-AN-005)", () => {
  it("bearer token + audit context; a district outside the officer's scope is refused before any call; the scheduler acts at state level", async () => {
    const c = client();
    const req = { districtPath: "ap.rng_guntur.dst_2814", shiftDate: "2026-12-03", shift: "EVENING" as const, topN: 10 };
    const analyst: AnalyticsCaller = { kind: "officer", userId: "an_gnt", scopePaths: ["ap.rng_guntur.dst_2814"] };
    await refused(c.computeRecommendations(analyst, { ...req, districtPath: "ap.rng_eluru.dst_2812" }), "OUT_OF_SCOPE", 403);
    await refused(c.computeRecommendations(officer, req), "OUT_OF_SCOPE", 403); // the district lies above an SDPO's scope
    expect(stub.hits).toHaveLength(0);
    await c.computeRecommendations(analyst, req);
    await c.computeRecommendations({ kind: "system", actor: "system:patrol-scheduler" }, req);
    expect(stub.hits.map((h) => [h.method, h.path, h.authorization])).toEqual([
      ["POST", "/v1/recommendations/compute", `Bearer ${TOKEN}`], ["POST", "/v1/recommendations/compute", `Bearer ${TOKEN}`],
    ]);
    expect(stub.hits[0].body).toEqual({ ...req, actingUserId: "an_gnt", scopePaths: ["ap.rng_guntur.dst_2814"] });
    expect(stub.hits[1].body).toEqual({ ...req, actingUserId: "system:patrol-scheduler", scopePaths: ["ap"] });
    stub.answer = () => ({ status: 503, body: { error: "ANALYTICS_UNAVAILABLE", message: "x", statusCode: 503, reason: "NO_APPROVED_MODEL" } });
    await refused(c.computeRecommendations(analyst, req), "ANALYTICS_UNAVAILABLE", 503, "NO_APPROVED_MODEL");
  });
});

describe("INT-ANALYTICS failure mapping", () => {
  it("5xx, connection reset, refused connection and timeout → ANALYTICS_UNAVAILABLE (UPSTREAM_DOWN)", async () => {
    stub.answer = () => ({ status: 500, body: { error: "INTERNAL_ERROR" } });
    await refused(client().computeTrends(stateOfficer, {}), "ANALYTICS_UNAVAILABLE", 503, "UPSTREAM_DOWN");
    stub.answer = () => "close";
    await refused(client().computeTrends(stateOfficer, {}), "ANALYTICS_UNAVAILABLE", 503, "UPSTREAM_DOWN");
    await refused(
      createAnalyticsClient({ baseUrl: "http://127.0.0.1:1", serviceToken: TOKEN }).computeTrends(stateOfficer, {}),
      "ANALYTICS_UNAVAILABLE", 503, "UPSTREAM_DOWN",
    );
    stub.answer = () => "hang";
    const t0 = Date.now();
    await refused(client().computeTrends(stateOfficer, {}, { timeoutMs: 300 }), "ANALYTICS_UNAVAILABLE", 503, "UPSTREAM_DOWN");
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("analytics 503 NO_APPROVED_MODEL passes through with its reason; 400 → VALIDATION_ERROR", async () => {
    stub.answer = () => ({ status: 503, body: { error: "ANALYTICS_UNAVAILABLE", message: "no approved model version", statusCode: 503, reason: "NO_APPROVED_MODEL" } });
    await refused(client().computeHotspots(officer, { areaPath: "ap.rng_guntur.dst_2814.sdv_01", ...W }), "ANALYTICS_UNAVAILABLE", 503, "NO_APPROVED_MODEL");
    stub.answer = () => ({ status: 400, body: { error: "VALIDATION_ERROR", message: "x", statusCode: 400 } });
    await refused(client().computeHotspots(officer, { areaPath: "ap.rng_guntur.dst_2814.sdv_01", ...W }), "VALIDATION_ERROR", 400);
  });

  it("health is reachable without scope and false when analytics is down", async () => {
    stub.answer = () => ({ status: 200, body: { status: "ok" } });
    expect(await client().health()).toBe(true);
    stub.answer = () => ({ status: 503, body: {} });
    expect(await client().health()).toBe(false);
  });
});

describe("every AN-004 call writes an analytics.risk_score audit_event", () => {
  let owner: pg.Pool;
  let worker: pg.Pool;
  const log: WorkerLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
  beforeAll(() => {
    const db = testDb();
    owner = new pg.Pool({ connectionString: db.migratorUrl, max: 2 });
    worker = new pg.Pool({ connectionString: db.workerUrl, max: 3 });
  });
  afterAll(async () => {
    await owner?.end();
    await worker?.end();
  });

  it("success and failure each produce exactly one audit row per call", async () => {
    const at = (iso: string) => new Date(Date.parse(`${iso}+05:30`));
    const count = async () =>
      Number((await owner.query("SELECT count(*) AS n FROM kavach.audit_event WHERE action = $1 AND detail->>'runDate' = '2026-12-20'", [RISK_AUDIT_ACTION])).rows[0].n);
    const job = (iso: string) => createRiskScoringJob({ client: client, now: () => at(iso) });
    stub.answer = () => ({ status: 502, body: {} });
    await job("2026-12-20T02:00:00").run({ pool: worker, log, signal: new AbortController().signal });
    expect([stub.hits.length, await count()]).toEqual([1, 1]);
    stub.answer = () => ({ status: 200, body: { modelVersionId: "00000000-0000-0000-0000-000000000000", threshold: 0.5, scores: [] } });
    await job("2026-12-20T02:01:00").run({ pool: worker, log, signal: new AbortController().signal });
    expect([stub.hits.length, await count()]).toEqual([2, 2]);
    const rows = (await owner.query("SELECT outcome FROM kavach.audit_event WHERE action = $1 AND detail->>'runDate' = '2026-12-20' ORDER BY audit_id", [RISK_AUDIT_ACTION])).rows;
    expect(rows.map((r) => r.outcome)).toEqual(["ERROR", "ALLOWED"]);
  });
});
