// FR-010 §8 risk-scoring worker job + CAV-B09 (lld/FR-010-tests.md TC-039..TC-042). Real kavach test DB (globalSetup):
// the job runs as kavach_worker, the usable view is read as kavach_api, fixtures are written as the migrator; services/
// analytics is a stub HTTP server. The IST clock is injected (fake clock).
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signOffAndApply } from "@puda/ai-signoff";
import { createAnalyticsClient } from "../analytics/client";
import { RISK_AUDIT_ACTION, RISK_SCORING_INTERVAL_MS, RISK_SCORING_JOB, createRiskScoringJob, istClock, riskScoringJob } from "../analytics/risk-raise";
import { KAVACH_REGISTRY } from "../signoff/registry";
import { WORKER_JOBS } from "../worker/jobs";
import type { WorkerLogger } from "../worker/job-registry";
import { testDb } from "./helpers";
import { startAnalyticsStub, type AnalyticsStub } from "./helpers/analytics-stub";
import { BASIS, N, posting } from "./helpers/signoff";

const TOKEN = "t".repeat(16) + Math.random().toString(36).slice(2).padEnd(24, "x");
const NODE = N.PS1;
let owner: pg.Pool;
let worker: pg.Pool;
let api: pg.Pool;
let stub: AnalyticsStub;
const logs: Array<{ m: string; f?: Record<string, unknown> }> = [];
const log: WorkerLogger = { info: (m, f) => void logs.push({ m, f }), warn: (m, f) => void logs.push({ m, f }), error: (m, f) => void logs.push({ m, f }) };

async function newModelVersion(): Promise<string> {
  const r = await owner.query(
    `INSERT INTO kavach.model_version (model_name, version, model_type, status, training_data_sha256, params)
     VALUES ('risk_rf', 'p15-' || gen_random_uuid(), 'CLASSIFIER', 'APPROVED', repeat('a', 64), '{}'::jsonb) RETURNING model_version_id::text AS id`,
  );
  // AM-013-1: the insert trigger forces CANDIDATE; test setup (owner) moves it to APPROVED in place of the FR-013 harness
  await owner.query("UPDATE kavach.model_version SET status = 'APPROVED' WHERE model_version_id = $1", [r.rows[0].id]);
  return r.rows[0].id;
}

async function storeScores(mv: string, scores: Array<{ personRef: string; score: number }>): Promise<void> {
  for (const s of scores) {
    await owner.query(
      `INSERT INTO analytics.risk_score (model_version_id, person_ref, node_path, score, contributions)
       VALUES ($1, $2, $3::ltree, $4, $5::jsonb)`,
      [mv, s.personRef, NODE, s.score, JSON.stringify({ baseline: 0.1, features: { prior_366_1095: s.score - 0.1 } })],
    );
  }
}

function answerWith(mv: string, scores: Array<{ personRef: string; score: number }>, threshold = 0.5) {
  return {
    status: 200,
    body: {
      modelVersionId: mv, modelName: "risk_rf", version: "20261203.1", threshold,
      scores: scores.map((s) => ({ personRef: s.personRef, nodePath: NODE, score: s.score, contributions: { baseline: 0.1, features: { prior_366_1095: s.score - 0.1 } } })),
    },
  };
}

const ist = (isoIst: string) => new Date(Date.parse(`${isoIst}+05:30`));
const jobAt = (when: Date) => createRiskScoringJob({ client: () => createAnalyticsClient({ baseUrl: stub.url, serviceToken: TOKEN }), now: () => when });
const ctx = () => ({ pool: worker, log, signal: new AbortController().signal });

async function auditRows(runDate: string) {
  return (
    await owner.query(
      `SELECT actor_user_id, resource, outcome, scope_paths::text[] AS scope, detail FROM kavach.audit_event
        WHERE action = $1 AND detail->>'runDate' = $2 ORDER BY audit_id`,
      [RISK_AUDIT_ACTION, runDate],
    )
  ).rows;
}

beforeAll(async () => {
  const db = testDb();
  owner = new pg.Pool({ connectionString: db.migratorUrl, max: 3 });
  worker = new pg.Pool({ connectionString: db.workerUrl, max: 4 });
  api = new pg.Pool({ connectionString: db.apiUrl, max: 3 });
  stub = await startAnalyticsStub();
});
afterAll(async () => {
  await stub?.close();
  await owner?.end();
  await worker?.end();
  await api?.end();
});

describe("risk-scoring job registration (LLD FR-010 §8)", () => {
  it("is in WORKER_JOBS, every 60 000 ms", () => {
    expect(WORKER_JOBS.find((j) => j.name === RISK_SCORING_JOB)).toBe(riskScoringJob);
    expect(RISK_SCORING_INTERVAL_MS).toBe(60_000);
  });
  it("IST clock helper", () => {
    expect(istClock(ist("2026-12-04T02:10:00"))).toEqual({ date: "2026-12-04", hour: 2 });
    expect(istClock(new Date("2026-12-03T20:29:59Z"))).toEqual({ date: "2026-12-04", hour: 1 });
  });
});

let mv39: string;
const P = (n: string) => `p15-t039-${n}`;

describe("TC-039 risk raise job", () => {
  it("02:10 IST: 3 scores (2 ≥ threshold) → 2 RISK_FLAG outputs PENDING_REVIEW, linked; audit ALLOWED; second tick does nothing", async () => {
    mv39 = await newModelVersion();
    const scores = [{ personRef: P("a"), score: 0.91 }, { personRef: P("b"), score: 0.62 }, { personRef: P("c"), score: 0.12 }];
    await storeScores(mv39, scores);
    stub.hits.length = 0;
    stub.answer = (h) => (h.path === "/v1/risk/score" ? answerWith(mv39, scores) : { status: 404, body: {} });
    const outside = jobAt(ist("2026-12-04T01:59:00"));
    await outside.run(ctx());
    await jobAt(ist("2026-12-04T03:00:00")).run(ctx());
    expect(stub.hits).toHaveLength(0); // only 02:00–02:59 IST

    await jobAt(ist("2026-12-04T02:10:00")).run(ctx());
    expect(stub.hits).toHaveLength(1);
    expect(stub.hits[0].authorization).toBe(`Bearer ${TOKEN}`);
    expect(stub.hits[0].body).toEqual({ nodePath: "ap", actingUserId: "system:risk-scoring", scopePaths: ["ap"] });

    const outs = (
      await owner.query(
        `SELECT o.output_id::text, o.output_type, o.status, o.requested_by, o.subject_ref, o.node_path::text, o.payload, o.explanation, o.model_ref, r.person_ref
           FROM analytics.risk_score r JOIN ai_output o ON o.output_id = r.output_id WHERE r.model_version_id = $1 ORDER BY r.person_ref`,
        [mv39],
      )
    ).rows;
    expect(outs.map((o) => o.person_ref)).toEqual([P("a"), P("b")]);
    for (const o of outs) {
      expect(o).toMatchObject({ output_type: "RISK_FLAG", status: "PENDING_REVIEW", requested_by: "system:risk-scoring", node_path: NODE, model_ref: "risk_rf@20261203.1" });
      expect(o.subject_ref).toBe(`risk_score:${mv39}:${o.person_ref}`);
      expect(o.payload).toMatchObject({ personRef: o.person_ref, modelVersionId: mv39, label: "synthetic" });
      expect(o.explanation.threshold).toBe(0.5);
    }
    const unlinked = await owner.query("SELECT output_id FROM analytics.risk_score WHERE model_version_id = $1 AND person_ref = $2", [mv39, P("c")]);
    expect(unlinked.rows[0].output_id).toBeNull();
    const a = await auditRows("2026-12-04");
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_user_id: "system:risk-scoring", resource: "analytics:risk_score:ap", outcome: "ALLOWED", scope: ["ap"] });
    expect(a[0].detail).toEqual({ runDate: "2026-12-04", modelVersionId: mv39, scored: 3, raised: 2 });

    await jobAt(ist("2026-12-04T02:11:00")).run(ctx()); // same IST day: already done
    expect(stub.hits).toHaveLength(1);
    expect(await auditRows("2026-12-04")).toHaveLength(1);
  });

  it("an already linked score is never raised twice (output_id IS NULL guard)", async () => {
    const scores = [{ personRef: P("a"), score: 0.91 }, { personRef: P("b"), score: 0.62 }];
    stub.answer = () => answerWith(mv39, scores);
    const before = (await owner.query("SELECT count(*)::int AS n FROM ai_output WHERE subject_ref LIKE $1", [`risk_score:${mv39}:%`])).rows[0].n;
    await jobAt(ist("2026-12-05T02:05:00")).run(ctx());
    const after = (await owner.query("SELECT count(*)::int AS n FROM ai_output WHERE subject_ref LIKE $1", [`risk_score:${mv39}:%`])).rows[0].n;
    expect(after).toBe(before);
    expect((await auditRows("2026-12-05"))[0].detail).toMatchObject({ scored: 2, raised: 0 });
  });
});

describe("TC-040 v_risk_score_usable hides unsigned scores (CAV-B09)", () => {
  const usable = async () =>
    (await api.query("SELECT person_ref FROM analytics.v_risk_score_usable WHERE model_version_id = $1 ORDER BY person_ref", [mv39])).rows.map((r) => r.person_ref);

  it("0 rows before sign-off; CONCUR (FR-012 single write path) → 1 row; REJECT on the other → still 1", async () => {
    expect(await usable()).toEqual([]);
    const ids = (
      await owner.query("SELECT person_ref, output_id::text FROM analytics.risk_score WHERE model_version_id = $1 AND output_id IS NOT NULL ORDER BY person_ref", [mv39])
    ).rows;
    const principal = { username: "sp_gnt_p15", source: "session" as const, scopePaths: [N.GNT], postings: [posting(N.GNT, "SP", 4, "Superintendent of Police, Guntur")], roles: ["sp"] };
    const sign = async (outputId: string, decision: "CONCUR" | "REJECT") => {
      const c = await api.connect();
      try {
        return await signOffAndApply(c, KAVACH_REGISTRY, { outputId, principal, decision, basis: BASIS, requestId: `p15-${decision}` });
      } finally {
        c.release();
      }
    };
    await sign(ids[0].output_id, "CONCUR");
    expect(await usable()).toEqual([P("a")]);
    await sign(ids[1].output_id, "REJECT");
    expect(await usable()).toEqual([P("a")]);
  });

  it("the api login cannot read analytics.risk_score directly (grant, not only review rule R-1)", async () => {
    await expect(api.query("SELECT 1 FROM analytics.risk_score LIMIT 1")).rejects.toMatchObject({ code: "42501" });
  });
});

describe("TC-041 review rule R-1", () => {
  it("no kavach-api route handler references analytics.risk_score", () => {
    const root = path.resolve(__dirname, "../routes");
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        const p = path.join(d, e);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|js)$/.test(e) && readFileSync(p, "utf8").includes("analytics.risk_score")) hits.push(p);
      }
    };
    walk(root);
    expect(hits).toEqual([]);
  });
});

describe("TC-042 analytics down during the risk job", () => {
  it("503 → no outputs, audit ERROR, log ANALYTICS_UNAVAILABLE; the next tick in 02:00–02:59 retries and succeeds", async () => {
    const mv = await newModelVersion();
    const scores = [{ personRef: "p15-t042-a", score: 0.8 }];
    await storeScores(mv, scores);
    stub.hits.length = 0;
    stub.answer = () => ({ status: 503, body: { error: "INTERNAL_ERROR", message: "down", statusCode: 503 } });
    logs.length = 0;
    await jobAt(ist("2026-12-06T02:00:30")).run(ctx());
    expect(stub.hits).toHaveLength(1);
    expect((await owner.query("SELECT count(*)::int AS n FROM ai_output WHERE subject_ref LIKE $1", [`risk_score:${mv}:%`])).rows[0].n).toBe(0);
    let a = await auditRows("2026-12-06");
    expect(a.map((r) => r.outcome)).toEqual(["ERROR"]);
    expect(a[0].detail).toMatchObject({ code: "ANALYTICS_UNAVAILABLE", reason: "UPSTREAM_DOWN" });
    expect(logs.some((l) => l.m === "ANALYTICS_UNAVAILABLE")).toBe(true);

    stub.answer = () => "close"; // connection reset is the same failure
    await jobAt(ist("2026-12-06T02:01:30")).run(ctx());
    expect(stub.hits).toHaveLength(2);
    expect((await auditRows("2026-12-06")).map((r) => r.outcome)).toEqual(["ERROR", "ERROR"]);

    stub.answer = () => answerWith(mv, scores);
    await jobAt(ist("2026-12-06T02:02:30")).run(ctx());
    expect(stub.hits).toHaveLength(3);
    a = await auditRows("2026-12-06");
    expect(a.map((r) => r.outcome)).toEqual(["ERROR", "ERROR", "ALLOWED"]);
    expect((await owner.query("SELECT count(*)::int AS n FROM ai_output WHERE subject_ref LIKE $1", [`risk_score:${mv}:%`])).rows[0].n).toBe(1);
    await jobAt(ist("2026-12-06T02:03:30")).run(ctx());
    expect(stub.hits).toHaveLength(3);
  });

  it("analytics not configured → audit ERROR, nothing raised", async () => {
    const job = createRiskScoringJob({ client: () => null, now: () => ist("2026-12-07T02:00:00") });
    await job.run(ctx());
    const a = await auditRows("2026-12-07");
    expect(a.map((r) => r.outcome)).toEqual(["ERROR"]);
  });
});
