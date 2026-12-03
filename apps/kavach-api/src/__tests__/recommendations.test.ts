// TS-FR014-INT-01 (lld/FR-014-tests.md TC-001, TC-012..TC-016, TC-018..TC-023, TC-025, TC-028 (API), TC-030..TC-036) with
// acceptance AT-FR014-01..10, AT-FR012-20 (patrol variant), AT-FR012-34 (MODIFY patrol payload), TS-AN-AUTH-01 (kavach
// side of AN-005), TS-AUDIT-01 (recommendation.create / .issue). Real throwaway kavach DB (TH-DB-READY); services/analytics
// is a stub on 127.0.0.1 answering canned AN-005 bodies; the app clock is a fake (far-future unique slots per case).
// Requesters (requirements v1.9 R-04, LLD D-17): the worker scheduler or a district crime analyst — never SP/CP or above.
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAnalyticsClient } from "../analytics/client";
import { aiOutputExpireJob } from "../signoff/expiry-job";
import { WORKER_JOBS } from "../worker/jobs";
import type { WorkerLogger } from "../worker/job-registry";
import { createPatrolScheduleJob, patrolScheduleJob, PATROL_SCHEDULE_INTERVAL_MS } from "../recommendations/schedule-job";
import { plannable, shiftWindow } from "../recommendations/shift";
import { stationStrengthRows } from "../../scripts/load-station-strength";
import { startAnalyticsStub, type AnalyticsStub } from "./helpers/analytics-stub";
import { BASIS } from "./helpers/signoff";
import {
  CI_GNT1A, PS1, PS9, as, auditRow, buildFr011App, loadReference, officer, owner as ownerPool, workerPool, type Officer,
} from "./fixtures/fr011";
import {
  GNT, GNT1, KRS, PS1_CD, PS17_CD, PS9_CD, RANGE, SCHEDULER, an005, approvedKde, atIst, directPlan, fr014Violations, freshDate, loadStrength,
  reserveDates, sign, tenAreas,
} from "./fixtures/fr014";

const TOKEN = randomBytes(24).toString("hex");
let db: pg.Pool;
let app: FastifyInstance;
let stub: AnalyticsStub;
let kde: { id: string; version: string };
const clock = { now: new Date() };
let analyst: Officer, sp: Officer, ig: Officer, dgp: Officer, sdpo: Officer, ci: Officer, sho1: Officer, sho9: Officer, spKrs: Officer, analystKrs: Officer;

/** the stub answers every AN-005 call with `answer` (default: ten Guntur areas) */
let answer: (body: Record<string, unknown>) => { status: number; body: unknown } | "hang";
const tenAnswer = () => {
  const t = tenAreas();
  return { status: 200, body: an005(kde.id, t.areas, t.strength) };
};

beforeAll(async () => {
  db = ownerPool();
  await loadReference(db);
  await loadStrength(db);
  await reserveDates(db);
  kde = await approvedKde(db);
  stub = await startAnalyticsStub();
  answer = tenAnswer;
  stub.answer = (hit) => answer(hit.body ?? {});
  const client = createAnalyticsClient({ baseUrl: stub.url, serviceToken: TOKEN });
  app = await buildFr011App({ analytics: client }, { now: () => clock.now });
  analyst = await officer(app, "analyst", GNT, "an_gnt");
  analystKrs = await officer(app, "analyst", KRS, "an_krs");
  sp = await officer(app, "sp", GNT, "sp_gnt");
  ig = await officer(app, "range_ig", RANGE, "ig_r1");
  dgp = await officer(app, "dgp", "ap", "dgp_ap");
  sdpo = await officer(app, "sdpo", GNT1, "sdpo_gnt1");
  ci = await officer(app, "ci", CI_GNT1A, "ci_gnt1a");
  sho1 = await officer(app, "sho", PS1, "sho_ps1");
  sho9 = await officer(app, "sho", PS9, "sho_ps9");
  spKrs = await officer(app, "sp", KRS, "sp_krs");
});
afterAll(async () => {
  await app?.close();
  await stub?.close();
  await db?.end();
});
afterEach(async () => {
  answer = tenAnswer;
  expect(await fr014Violations(db)).toEqual({});
});

/** a fresh date D with the fake clock at 13:00 IST on D (EVENING starts in 1 h; NIGHT in 9 h) */
function freshSlot(hh = 13): string {
  const d = freshDate();
  clock.now = atIst(d, hh);
  return d;
}
const create = (who: Officer, body: object) => as(app, who, "POST", "/api/v1/recommendations", body);
const get = (who: Officer, id: string) => as(app, who, "GET", `/api/v1/recommendations/${id}`);
const list = (who: Officer, qs: string) => as(app, who, "GET", `/api/v1/recommendations?${qs}`);
const issue = (who: Officer, id: string, payload?: object) => as(app, who, "POST", `/api/v1/recommendations/${id}/issue`, payload);
const signQ = (who: Officer, outputId: string, body: object) => as(app, who, "POST", `/api/v1/signoff/queue/kavach/${outputId}/signoff`, body);
const count = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0].n as number;
const plansFor = (d: string) => count("SELECT count(*)::int AS n FROM kavach.recommendation WHERE shift_date = $1::date", [d]);

describe("TC-001 / AT-FR014-09 shift windows (AMB-29) and plannable shifts (D-8)", () => {
  it("MORNING / EVENING / NIGHT of 2026-12-03 in UTC; the night crosses midnight", () => {
    const w = (s: "MORNING" | "EVENING" | "NIGHT") => shiftWindow("2026-12-03", s);
    expect([w("MORNING").startUtc.toISOString(), w("MORNING").endUtc.toISOString()]).toEqual(["2026-12-03T00:30:00.000Z", "2026-12-03T08:30:00.000Z"]);
    expect([w("EVENING").startUtc.toISOString(), w("EVENING").endUtc.toISOString()]).toEqual(["2026-12-03T08:30:00.000Z", "2026-12-03T16:30:00.000Z"]);
    expect([w("NIGHT").startUtc.toISOString(), w("NIGHT").endUtc.toISOString()]).toEqual(["2026-12-03T16:30:00.000Z", "2026-12-04T00:30:00.000Z"]);
    const now = atIst("2026-12-03", 13);
    expect(plannable("2026-12-03", "MORNING", now)).toEqual({ ok: true }); // current
    expect(plannable("2026-12-02", "NIGHT", now)).toEqual({ ok: false, reason: "SHIFT_PAST" });
    expect(plannable("2026-12-04", "EVENING", now)).toEqual({ ok: false, reason: "SHIFT_FUTURE" }); // starts in 25 h
  });

  it("AT-FR014-09: generated MORNING, EVENING and NIGHT plans expire at D 14:00, D 22:00 and D+1 06:00 IST", async () => {
    const d = freshDate();
    clock.now = atIst(d, 5); // all three start within 24 h
    const exp: string[] = [];
    for (const shift of ["MORNING", "EVENING", "NIGHT"]) {
      const r = await create(analyst, { districtPath: GNT, shiftDate: d, shift });
      expect(r.statusCode, r.body).toBe(201);
      exp.push(r.json().expiresAt);
      const o = await db.query("SELECT o.expires_at FROM ai_output o JOIN kavach.recommendation r USING (output_id) WHERE r.recommendation_id = $1", [r.json().recommendationId]);
      expect(o.rows[0].expires_at.toISOString()).toBe(r.json().expiresAt);
    }
    expect(exp).toEqual([atIst(d, 14).toISOString(), atIst(d, 22).toISOString(), atIst(d, 30).toISOString()]);
  });
});

describe("TC-012 / AT-FR014-01 / AT-FR014-03 create (analyst) — PENDING_SIGNOFF, one output, areas = payload", () => {
  it("201 PENDING_SIGNOFF / PENDING_REVIEW; output, recommendation and 10 areas in one transaction; analytics called with the verified scope", async () => {
    const d = freshSlot();
    stub.hits.length = 0;
    const r = await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" });
    expect(r.statusCode, r.body).toBe(201);
    const rec = r.json();
    expect(rec).toMatchObject({ districtPath: GNT, shiftDate: d, shift: "EVENING", status: "PENDING_SIGNOFF", outputStatus: "PENDING_REVIEW", requestedBy: "an_gnt", signoff: null, issue: null });
    expect(rec.provenance).toMatchObject({ datasetProvenance: "synthetic", modelVersionId: kde.id, stale: false });
    expect(rec.expiresAt).toBe(atIst(d, 22).toISOString());
    expect(rec.areas).toHaveLength(10);
    expect(rec.areas.map((a: { rankNo: number }) => a.rankNo)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const risks = rec.areas.map((a: { predictedRisk: number }) => a.predictedRisk);
    expect(risks).toEqual([...risks].sort((a: number, b: number) => b - a));
    for (const a of rec.areas) expect(a.reasons.length).toBeGreaterThanOrEqual(1);
    expect(rec.stations.find((s: { psCd: string }) => s.psCd === PS1_CD)).toEqual({ psCd: PS1_CD, availableOfficers: 8, availableVehicles: 2, allocatedOfficers: 8, allocatedVehicles: 2, isSynthetic: true });
    // the gate row
    const o = (await db.query("SELECT * FROM ai_output WHERE output_id = $1", [rec.outputId])).rows[0];
    expect(o).toMatchObject({ output_type: "PATROL_RECOMMENDATION", node_path: GNT, requested_by: "an_gnt", status: "PENDING_REVIEW", subject_ref: `recommendation:${rec.recommendationId}` });
    expect(o.model_ref).toBe(`hotspot_kde@${kde.version}`);
    expect(o.payload).toMatchObject({ recommendationId: rec.recommendationId, label: "synthetic", modelVersionId: kde.id });
    expect(o.payload.stations).toContainEqual({ psCd: PS1_CD, availableOfficers: 8, availableVehicles: 2, isSynthetic: true });
    expect(o.explanation).toMatchObject({ method: "SHIFT_KDE_GRID", allocation: "D_HONDT_CAPPED", bandwidthM: 500, topN: 10 });
    expect(o.sources).toEqual([{ kind: "model_version", id: kde.id, name: "hotspot_kde", version: kde.version }, { kind: "station_strength", synthetic: true }]);
    const rows = await db.query("SELECT rank_no, ps_cd, beat_officers, vehicles, predicted_risk::float8 AS risk FROM kavach.recommendation_area WHERE recommendation_id = $1 ORDER BY rank_no", [rec.recommendationId]);
    expect(rows.rows.map((x) => [x.rank_no, x.ps_cd, x.beat_officers, x.vehicles, x.risk])).toEqual(o.payload.areas.map((a: { rankNo: number; psCd: string; beatOfficers: number; vehicles: number; predictedRisk: number }) => [a.rankNo, a.psCd, a.beatOfficers, a.vehicles, a.predictedRisk]));
    // TS-AN-AUTH-01 kavach side: bearer token, acting user + verified scope, district and default topN
    expect(stub.hits).toHaveLength(1);
    expect(stub.hits[0]).toMatchObject({ method: "POST", path: "/v1/recommendations/compute", authorization: `Bearer ${TOKEN}` });
    expect(stub.hits[0].body).toEqual({ districtPath: GNT, shiftDate: d, shift: "EVENING", topN: 10, actingUserId: "an_gnt", scopePaths: [GNT] });
    // TS-AUDIT-01
    const audit = await auditRow(db, "SELECT * FROM kavach.audit_event WHERE action = 'recommendation.create' AND detail->>'recommendationId' = $1", [rec.recommendationId]);
    expect(audit).toMatchObject({ actor_user_id: "an_gnt", outcome: "ALLOWED" });
    expect(audit?.detail).toMatchObject({ outputId: rec.outputId, districtPath: GNT, shiftDate: d, shift: "EVENING", areas: 10 });
  });

  it("AT-FR014-03: issue immediately → 409 RECOMMENDATION_NOT_SIGNED; no issue row; SHOs see nothing (TC-023, AT-FR012-02)", async () => {
    const d = freshSlot();
    const rec = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).json();
    const r = await issue(sp, rec.recommendationId);
    expect([r.statusCode, r.json().error]).toEqual([409, "RECOMMENDATION_NOT_SIGNED"]);
    expect(await count("SELECT count(*)::int AS n FROM kavach.recommendation_issue WHERE recommendation_id = $1", [rec.recommendationId])).toBe(0);
    expect((await list(sho1, `shiftDate=${d}`)).json().items).toEqual([]);
    expect((await get(sho1, rec.recommendationId)).statusCode).toBe(404);
  });

  it("topN is passed through (1..50); topN 51 → 400 VALIDATION_ERROR", async () => {
    const d = freshSlot();
    stub.hits.length = 0;
    const t = tenAreas();
    answer = () => ({ status: 200, body: an005(kde.id, t.areas.slice(0, 3), t.strength) });
    expect((await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING", topN: 3 })).statusCode).toBe(201);
    expect(stub.hits[0].body?.topN).toBe(3);
    const bad = await create(analyst, { districtPath: GNT, shiftDate: d, shift: "NIGHT", topN: 51 });
    expect([bad.statusCode, bad.json().error]).toEqual([400, "VALIDATION_ERROR"]);
  });
});

describe("TC-013 / AT-FR014-02 / AT-FR014-10 who may request", () => {
  it("analyst of another district → 403 OUT_OF_SCOPE; a sub-division path → 400; nothing created, analytics not called", async () => {
    const d = freshSlot();
    stub.hits.length = 0;
    const r = await create(analyst, { districtPath: KRS, shiftDate: d, shift: "EVENING" });
    expect([r.statusCode, r.json().error]).toEqual([403, "OUT_OF_SCOPE"]);
    const sub = await create(analyst, { districtPath: GNT1, shiftDate: d, shift: "EVENING" });
    expect([sub.statusCode, sub.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    expect(stub.hits).toHaveLength(0);
    expect(await plansFor(d)).toBe(0);
    const audit = await auditRow(db, "SELECT * FROM kavach.audit_event WHERE action = 'recommendation.create' AND outcome = 'DENIED' AND detail->>'shiftDate' = $1", [d]);
    expect(audit).toMatchObject({ actor_user_id: "an_gnt", outcome: "DENIED" }); // TC-035
  });

  it("SP, IG, DGP, SDPO, CI, SHO (and the Krishna SP) are refused 403 FORBIDDEN — they sign, never request; nothing created", async () => {
    const d = freshSlot();
    for (const who of [sp, ig, dgp, sdpo, ci, sho1, spKrs]) {
      const r = await create(who, { districtPath: GNT, shiftDate: d, shift: "EVENING" });
      expect([who.username, r.statusCode, r.json().error]).toEqual([who.username, 403, "FORBIDDEN"]);
    }
    // an analyst whose posting is not at the district node (e.g. a sub-division analyst) does not request either
    const subAnalyst = await officer(app, "analyst", GNT1, "an_gnt1");
    expect((await create(subAnalyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).statusCode).toBe(403);
    // an account holding both the analyst and the SP role is an SP: refused
    const token = await app.kavach.session.generateToken({ user_id: "an_sp", user_type: "PLATFORM_USER", roles: ["analyst", "sp"], scopePaths: [GNT], postings: [{ path: GNT, rank: "SP", rank_level: 4, designation: "SP" }] });
    expect((await create({ ...analyst, username: "an_sp", cookie: `kavach_session=${token}` }, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).statusCode).toBe(403);
    // … and so is one holding the analyst and a below-district officer role (review finding 5)
    const t2 = await app.kavach.session.generateToken({ user_id: "an_sdpo", user_type: "PLATFORM_USER", roles: ["analyst", "sdpo"], scopePaths: [GNT], postings: [{ path: GNT, rank: null, rank_level: null, designation: null }] });
    expect((await create({ ...analyst, username: "an_sdpo", cookie: `kavach_session=${t2}` }, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).statusCode).toBe(403);
    expect(await plansFor(d)).toBe(0);
  });

  it("AT-FR014-10: the worker scheduler plans the next shift as 'system' (worker login); the plan is PENDING_REVIEW and signable by the SP", async () => {
    const d = freshDate();
    const now = atIst(d, 12, 30); // EVENING starts in 1.5 h
    stub.hits.length = 0;
    answer = (body) => (body.districtPath === GNT ? tenAnswer() : { status: 200, body: { modelVersionId: kde.id, areas: [], stations: [] } });
    const worker = workerPool();
    const logs: Array<[string, Record<string, unknown> | undefined]> = [];
    const log: WorkerLogger = { info: (m, f) => logs.push([m, f]), warn: (m, f) => logs.push([m, f]), error: (m, f) => logs.push([m, f]) };
    try {
      const job = createPatrolScheduleJob({ client: () => createAnalyticsClient({ baseUrl: stub.url, serviceToken: TOKEN }), now: () => now });
      await job.run({ pool: worker, log, signal: new AbortController().signal });
      const plan = await db.query(
        `SELECT r.recommendation_id, o.requested_by, o.status, o.output_id FROM kavach.recommendation r JOIN ai_output o USING (output_id)
          WHERE r.district_path = $1::ltree AND r.shift_date = $2::date AND r.shift = 'EVENING'`,
        [GNT, d],
      );
      expect(plan.rows).toHaveLength(1);
      expect(plan.rows[0]).toMatchObject({ requested_by: SCHEDULER, status: "PENDING_REVIEW" });
      const hit = stub.hits.find((h) => h.body?.districtPath === GNT);
      expect(hit?.body).toMatchObject({ actingUserId: "system:patrol-scheduler", scopePaths: ["ap"], shiftDate: d, shift: "EVENING", topN: 10 });
      expect(logs.some(([m, f]) => m === "PATROL_SCHEDULE_SKIPPED" && f?.code === "CONFLICT")).toBe(true); // other districts: no candidates
      const audit = await auditRow(db, "SELECT * FROM kavach.audit_event WHERE action = 'recommendation.create' AND actor_user_id = $1 AND detail->>'shiftDate' = $2", [SCHEDULER, d]);
      expect(audit?.outcome).toBe("ALLOWED");
      // a second run finds the live plan: nothing new
      await job.run({ pool: worker, log, signal: new AbortController().signal });
      expect(await plansFor(d)).toBe(1);
      // signable by the district SP (rank 4) through the queue (the scheduler is never the signer)
      const s = await signQ(sp, plan.rows[0].output_id, { decision: "CONCUR", basis: BASIS });
      expect(s.statusCode, s.body).toBe(201);
      clock.now = now;
      expect((await get(sp, plan.rows[0].recommendation_id)).json()).toMatchObject({ status: "SIGNED", requestedBy: SCHEDULER, signoff: { signerUserId: "sp_gnt", decision: "CONCUR" } });
      // outside the 2 h lead nothing is planned
      const later = freshDate();
      await createPatrolScheduleJob({ client: () => createAnalyticsClient({ baseUrl: stub.url, serviceToken: TOKEN }), now: () => atIst(later, 9) }).run({ pool: worker, log, signal: new AbortController().signal });
      expect(await plansFor(later)).toBe(0);
    } finally {
      await worker.end();
    }
    expect(WORKER_JOBS).toContain(patrolScheduleJob);
    expect(patrolScheduleJob.intervalMs).toBe(PATROL_SCHEDULE_INTERVAL_MS);
    expect(PATROL_SCHEDULE_INTERVAL_MS).toBe(900_000);
  });
});

describe("TC-014 plannable shifts (D-8, Q-012)", () => {
  it("ended shift and a shift starting in 25 h → 400 VALIDATION_ERROR; the current and the next shift → 201", async () => {
    const d = freshSlot(13); // MORNING (current), EVENING next
    const past = await create(analyst, { districtPath: GNT, shiftDate: freshDateBefore(d), shift: "NIGHT" });
    expect([past.statusCode, past.json().error, past.json().details?.reason]).toEqual([400, "VALIDATION_ERROR", "SHIFT_PAST"]);
    const far = await create(analyst, { districtPath: GNT, shiftDate: nextDay(d), shift: "EVENING" }); // starts in 25 h
    expect([far.statusCode, far.json().error, far.json().details?.reason]).toEqual([400, "VALIDATION_ERROR", "SHIFT_FUTURE"]);
    expect((await create(analyst, { districtPath: GNT, shiftDate: d, shift: "MORNING" })).statusCode).toBe(201);
    expect((await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).statusCode).toBe(201);
  });
});
function nextDay(d: string): string {
  return new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}
function freshDateBefore(d: string): string {
  return new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

describe("TC-015 one live plan per district × date × shift (D-9)", () => {
  it("second create → 409 CONFLICT with details.recommendationId; two concurrent → exactly one 201; after REJECT → 201", async () => {
    const d = freshSlot();
    const first = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).json();
    const again = await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" });
    expect([again.statusCode, again.json().error, again.json().details]).toEqual([409, "CONFLICT", { recommendationId: first.recommendationId }]);
    const [a, b] = await Promise.all([
      create(analyst, { districtPath: GNT, shiftDate: d, shift: "NIGHT" }),
      create(analyst, { districtPath: GNT, shiftDate: d, shift: "NIGHT" }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    await sign(db, first.outputId, "REJECT");
    const regen = await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" });
    expect(regen.statusCode, regen.body).toBe(201);
    expect((await get(sp, first.recommendationId)).json().status).toBe("REJECTED");
  });
});

describe("TC-016 / AT-FR014-08 analytics down, empty, defective", () => {
  it("503 (reason passed through, Retry-After 30) for a 503 and a timeout — nothing created; no areas → 409 noCandidateCells; a foreign station → 500", async () => {
    const d = freshSlot();
    answer = () => ({ status: 503, body: { error: "ANALYTICS_UNAVAILABLE", message: "x", statusCode: 503, reason: "NO_APPROVED_MODEL" } });
    let r = await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" });
    expect([r.statusCode, r.json().error, r.json().reason, r.headers["retry-after"]]).toEqual([503, "ANALYTICS_UNAVAILABLE", "NO_APPROVED_MODEL", "30"]);
    answer = () => "hang";
    r = await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" });
    expect([r.statusCode, r.json().error, r.json().reason, r.headers["retry-after"]]).toEqual([503, "ANALYTICS_UNAVAILABLE", "UPSTREAM_DOWN", "30"]);
    answer = () => ({ status: 200, body: { modelVersionId: kde.id, areas: [], stations: [] } });
    r = await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" });
    expect([r.statusCode, r.json().error, r.json().details]).toEqual([409, "CONFLICT", { noCandidateCells: true }]);
    answer = () => ({ status: 200, body: an005(kde.id, [{ ps: "28120001", officers: 1, vehicles: 0 }], { "28120001": [4, 1] }) }); // a Krishna station
    r = await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" });
    expect([r.statusCode, r.json().error, r.json().message]).toEqual([500, "INTERNAL_ERROR", "Unexpected analytics answer"]); // no internal detail
    // allocation above the snapshot strength / a non-KDE model version are analytics defects too
    answer = () => ({ status: 200, body: an005(kde.id, [{ ps: PS1_CD, officers: 4, vehicles: 1 }, { ps: PS1_CD, officers: 4, vehicles: 1 }], { [PS1_CD]: [6, 2] }) });
    expect((await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).statusCode).toBe(500);
    const dbscan = await db.query("INSERT INTO kavach.model_version (model_name, version, model_type, status, training_data_sha256, params) VALUES ('hotspot_dbscan', 'p18-' || gen_random_uuid(), 'CLUSTERING', 'CANDIDATE', repeat('d', 64), '{}') RETURNING model_version_id::text AS id");
    await db.query("UPDATE kavach.model_version SET status = 'APPROVED' WHERE model_version_id = $1", [dbscan.rows[0].id]);
    answer = () => ({ status: 200, body: an005(dbscan.rows[0].id, tenAreas().areas, tenAreas().strength) });
    expect((await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).statusCode).toBe(500);
    await db.query("UPDATE kavach.model_version SET status = 'RETIRED' WHERE model_version_id = $1", [dbscan.rows[0].id]);
    expect(await plansFor(d)).toBe(0);
  }, 30_000);
});

describe("sign-off through the FR-012 queue (TC-018..TC-021; T-RC-01..03)", () => {
  it("TC-018 (amended 2026-12-03) district SP CONCUR → SIGNED; requesting analyst → AI_SIGNOFF_SELF; sdpo_gnt1 (rank 3, covering) → AI_SIGNOFF_RANK; SP of another district → 404", async () => {
    const d = freshSlot();
    const rec = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).json();
    // the requesting analyst: the sign-off write path (signOffAndApply) refuses AI_SIGNOFF_SELF; the queue route itself
    // is denied to the analyst role by auth-matrix kavachForwardSignoff (analyst: deny) → 403 FORBIDDEN before it
    await expect(sign(db, rec.outputId, "CONCUR", undefined, { username: "an_gnt", posting: { path: GNT, rank: null, rank_level: null, designation: null } }))
      .rejects.toMatchObject({ code: "AI_SIGNOFF_SELF", statusCode: 403 });
    const self = await signQ(analyst, rec.outputId, { decision: "CONCUR", basis: BASIS });
    expect([self.statusCode, self.json().error]).toEqual([403, "FORBIDDEN"]);
    const sdpoGnt1 = await officer(app, "sdpo", GNT, "sdpo_gnt1"); // rank-3 posting covering the district
    const low = await signQ(sdpoGnt1, rec.outputId, { decision: "CONCUR", basis: BASIS });
    expect([low.statusCode, low.json().error]).toEqual([403, "AI_SIGNOFF_RANK"]);
    const other = await signQ(spKrs, rec.outputId, { decision: "CONCUR", basis: BASIS });
    expect([other.statusCode, other.json().error]).toEqual([404, "NOT_FOUND"]);
    expect(await count("SELECT count(*)::int AS n FROM ai_signoff WHERE output_id = $1", [rec.outputId])).toBe(0);
    const ok = await signQ(sp, rec.outputId, { decision: "CONCUR", basis: BASIS });
    expect(ok.statusCode, ok.body).toBe(201);
    const g = (await get(sp, rec.recommendationId)).json();
    expect(g).toMatchObject({ status: "SIGNED", outputStatus: "SIGNED_CONCUR", signoff: { signerUserId: "sp_gnt", signerRankLevel: 4, decision: "CONCUR", basis: BASIS } });
  });

  it("TC-018 a requester never signs its own plan (AI_SIGNOFF_SELF, DB-enforced)", async () => {
    const p = await directPlan(db, { expiresAt: atIst(freshDate(), 22), modelVersionId: kde.id, requestedBy: "sp_gnt" });
    const r = await signQ(sp, p.outputId, { decision: "CONCUR", basis: BASIS });
    expect([r.statusCode, r.json().error]).toEqual([403, "AI_SIGNOFF_SELF"]);
  });

  it("TC-019 / AT-FR012-34 MODIFY area 1 officers 3 → 4 → SIGNED_MODIFIED; full view shows the original; after issue the SHO sees 4 only", async () => {
    const d = freshSlot();
    const rec = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).json();
    expect(rec.areas[0]).toMatchObject({ rankNo: 1, psCd: PS1_CD, beatOfficers: 3 });
    // PS1 has 8 officers in the snapshot and uses 8 (3+2+2+1): move one from rank 8 to rank 1
    const mp = { areas: rec.areas.map((a: { rankNo: number; beatOfficers: number; vehicles: number }) => ({ rankNo: a.rankNo, beatOfficers: a.rankNo === 1 ? 4 : a.rankNo === 8 ? 0 : a.beatOfficers, vehicles: a.vehicles })) };
    const s = await signQ(ig, rec.outputId, { decision: "MODIFY", basis: BASIS, modifiedPayload: mp });
    expect(s.statusCode, s.body).toBe(201);
    let g = (await get(sp, rec.recommendationId)).json();
    expect([g.status, g.outputStatus]).toEqual(["SIGNED", "SIGNED_MODIFIED"]);
    expect(g.areas[0]).toMatchObject({ rankNo: 1, beatOfficers: 4, originalBeatOfficers: 3, originalVehicles: null });
    expect(g.areas[1]).toMatchObject({ rankNo: 2, originalBeatOfficers: null });
    expect(g.stations.find((x: { psCd: string }) => x.psCd === PS1_CD)).toMatchObject({ allocatedOfficers: 8, availableOfficers: 8 });
    expect((await issue(sp, rec.recommendationId)).statusCode).toBe(201);
    const shoView = (await list(sho1, `status=ISSUED&shiftDate=${d}`)).json().items;
    expect(shoView).toHaveLength(1);
    expect(shoView[0].areas[0]).toEqual(expect.objectContaining({ rankNo: 1, beatOfficers: 4 }));
    expect(shoView[0].areas[0]).not.toHaveProperty("originalBeatOfficers");
    expect(shoView[0].signoff.modifiedPayload).toBeNull();
    // the original AI payload stays retrievable as the AI output (not usable)
    const o = (await db.query("SELECT payload FROM ai_output WHERE output_id = $1", [rec.outputId])).rows[0];
    expect(o.payload.areas[0].beatOfficers).toBe(3);
    // TC-036 FR-011 consumers: ISSUED_PLAN at PS1 shows the effective allocation; RECO_STATUS counts ISSUED
    clock.now = atIst(d, 15); // inside the EVENING shift
    const st = (await as(app, sho1, "GET", `/api/v1/dashboards/POLICE_STATION?nodePath=${PS1}`)).json();
    const tile = st.tiles.find((t: { kpi: string }) => t.kpi === "ISSUED_PLAN");
    const plan = tile.value.plans.find((p: { recommendationId: string }) => p.recommendationId === rec.recommendationId);
    expect(plan.areas.find((a: { rankNo: number }) => a.rankNo === 1)).toMatchObject({ psCd: PS1_CD, beatOfficers: 4 });
    expect(plan.issuedBy).toBe("sp_gnt");
    const dist = (await as(app, sp, "GET", `/api/v1/dashboards/DISTRICT?nodePath=${GNT}`)).json();
    expect(dist.tiles.find((t: { kpi: string }) => t.kpi === "RECO_STATUS").value).toMatchObject({ shiftDate: d, shift: "EVENING", ISSUED: 1 });
  });

  it("TC-020 REJECT → REJECTED; issue → 409 RECOMMENDATION_NOT_SIGNED", async () => {
    const d = freshSlot();
    const rec = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).json();
    expect((await signQ(sp, rec.outputId, { decision: "REJECT", basis: BASIS })).statusCode).toBe(201);
    expect((await get(sp, rec.recommendationId)).json()).toMatchObject({ status: "REJECTED", outputStatus: "REJECTED" });
    const r = await issue(sp, rec.recommendationId);
    expect([r.statusCode, r.json().error]).toEqual([409, "RECOMMENDATION_NOT_SIGNED"]);
  });

  it("TC-021 / AT-FR012-20 expiry at the end of the shift: sign refused AI_SIGNOFF_EXPIRED, status EXPIRED, issue refused, the sweep keeps it EXPIRED", async () => {
    clock.now = new Date();
    const exp = new Date((await db.query("SELECT now() + interval '3 seconds' AS t")).rows[0].t);
    const p = await directPlan(db, { expiresAt: exp, modelVersionId: kde.id });
    const control = await directPlan(db, { expiresAt: new Date(exp.getTime() + 3_600_000), modelVersionId: kde.id });
    expect((await signQ(sp, control.outputId, { decision: "CONCUR", basis: BASIS })).statusCode).toBe(201); // control within the shift
    await new Promise((r) => setTimeout(r, 4000));
    clock.now = new Date();
    const s = await signQ(sp, p.outputId, { decision: "CONCUR", basis: BASIS });
    expect([s.statusCode, s.json().error]).toEqual([409, "AI_SIGNOFF_EXPIRED"]);
    expect((await get(sp, p.recommendationId)).json()).toMatchObject({ status: "EXPIRED", outputStatus: "EXPIRED" });
    const i = await issue(sp, p.recommendationId);
    expect([i.statusCode, i.json().error]).toEqual([409, "RECOMMENDATION_NOT_SIGNED"]);
    const logs: string[] = [];
    await aiOutputExpireJob.run({ pool: db, log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) }, signal: new AbortController().signal });
    expect((await db.query("SELECT status FROM ai_output WHERE output_id = $1", [p.outputId])).rows[0].status).toBe("EXPIRED");
    expect((await get(sp, p.recommendationId)).json().status).toBe("EXPIRED");
    expect(await count("SELECT count(*)::int AS n FROM ai_signoff WHERE output_id = $1", [p.outputId])).toBe(0);
  }, 20_000);
});

describe("issue (TC-022, TC-025, TC-028, TC-030; T-RC-04)", () => {
  it("TC-022 / AT-FR014-04 signed plan issued once to its stations: PS1 sees its areas, PS9 its own, a station outside none; audit", async () => {
    const d = freshSlot();
    const t = tenAreas();
    answer = () => ({ status: 200, body: an005(kde.id, t.areas.filter((a) => a.ps !== PS9_CD), { [PS1_CD]: t.strength[PS1_CD], [PS17_CD]: t.strength[PS17_CD] }) });
    const rec = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).json();
    const signoffId = await sign(db, rec.outputId);
    const r = await issue(sp, rec.recommendationId);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ status: "ISSUED", issue: { issuedBy: "sp_gnt", signoffId } });
    const a1 = (await list(sho1, `status=ISSUED&shiftDate=${d}`)).json().items;
    expect(a1).toHaveLength(1);
    expect(a1[0].areas.every((a: { psCd: string }) => a.psCd === PS1_CD)).toBe(true);
    expect(a1[0].areas.length).toBe(4);
    expect(a1[0].stations.map((s: { psCd: string }) => s.psCd)).toEqual([PS1_CD]);
    expect((await list(sho9, `status=ISSUED&shiftDate=${d}`)).json().items).toEqual([]);
    expect((await get(sho9, rec.recommendationId)).statusCode).toBe(404);
    const audit = await auditRow(db, "SELECT * FROM kavach.audit_event WHERE action = 'recommendation.issue' AND detail->>'recommendationId' = $1 AND outcome = 'ALLOWED'", [rec.recommendationId]);
    expect(audit).toMatchObject({ actor_user_id: "sp_gnt" });
    expect(audit?.detail).toMatchObject({ outputId: rec.outputId, signoffId, stations: 2 });
    // TC-025: a second issue → 409 RECOMMENDATION_ALREADY_ISSUED
    const again = await issue(sp, rec.recommendationId);
    expect([again.statusCode, again.json().error]).toEqual([409, "RECOMMENDATION_ALREADY_ISSUED"]);
  });

  it("TC-025 two concurrent issues → exactly one 201; the Krishna SP and an analyst cannot issue", async () => {
    const d = freshSlot();
    const rec = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).json();
    await sign(db, rec.outputId);
    expect((await issue(spKrs, rec.recommendationId)).statusCode).toBe(404);
    expect([(await issue(analyst, rec.recommendationId)).statusCode, (await issue(sdpo, rec.recommendationId)).statusCode]).toEqual([403, 403]);
    const [a, b] = await Promise.all([issue(sp, rec.recommendationId), issue(dgp, rec.recommendationId)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    expect(await count("SELECT count(*)::int AS n FROM kavach.recommendation_issue WHERE recommendation_id = $1", [rec.recommendationId])).toBe(1);
  });

  it("TC-028 issue after the shift end → 409 RECOMMENDATION_NOT_SIGNED (application clock) — the DB guard is in the state-machine suite", async () => {
    const d = freshSlot();
    const rec = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).json();
    await sign(db, rec.outputId);
    clock.now = atIst(d, 22, 0); // = expires_at
    const r = await issue(sp, rec.recommendationId);
    expect([r.statusCode, r.json().error]).toEqual([409, "RECOMMENDATION_NOT_SIGNED"]);
    expect(await count("SELECT count(*)::int AS n FROM kavach.recommendation_issue WHERE recommendation_id = $1", [rec.recommendationId])).toBe(0);
  });

  it("TC-030 / AT-FR012-22 the issue body is never read: A's signoffId/outputId for pending B → 409 RECOMMENDATION_NOT_SIGNED", async () => {
    const d = freshSlot();
    const A = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).json();
    const B = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "NIGHT" })).json();
    const sa = await sign(db, A.outputId);
    const r = await issue(sp, B.recommendationId, { signoffId: sa, outputId: A.outputId });
    expect([r.statusCode, r.json().error]).toEqual([409, "RECOMMENDATION_NOT_SIGNED"]);
    expect(await count("SELECT count(*)::int AS n FROM kavach.recommendation_issue WHERE recommendation_id = $1", [B.recommendationId])).toBe(0);
  });
});

describe("TC-031 / AT-FR014-07 MODIFY validator (inside the sign-off transaction)", () => {
  it("above strength, missing / extra rank, extra key, negative → 400; unchanged → AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED; nothing written", async () => {
    const d = freshSlot();
    const rec = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).json();
    const base = rec.areas.map((a: { rankNo: number; beatOfficers: number; vehicles: number }) => ({ rankNo: a.rankNo, beatOfficers: a.beatOfficers, vehicles: a.vehicles }));
    const over = base.map((a: { rankNo: number; beatOfficers: number }) => (a.rankNo === 1 ? { ...a, beatOfficers: 4 } : a)); // PS1 9 of 8
    let r = await signQ(sp, rec.outputId, { decision: "MODIFY", basis: BASIS, modifiedPayload: { areas: over } });
    expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    expect(r.json().details).toEqual({ psCd: PS1_CD, field: "beatOfficers", available: 8, requested: 9 });
    for (const bad of [
      { areas: base.slice(1) },
      { areas: [...base, { rankNo: 11, beatOfficers: 0, vehicles: 0 }] },
      { areas: base, extra: 1 },
      { areas: base.map((a: object, k: number) => (k === 1 ? { ...a, beatOfficers: -1 } : a)) },
    ]) {
      r = await signQ(sp, rec.outputId, { decision: "MODIFY", basis: BASIS, modifiedPayload: bad });
      expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    }
    r = await signQ(sp, rec.outputId, { decision: "MODIFY", basis: BASIS, modifiedPayload: { areas: base } });
    expect([r.statusCode, r.json().error]).toEqual([400, "AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED"]);
    expect(await count("SELECT count(*)::int AS n FROM ai_signoff WHERE output_id = $1", [rec.outputId])).toBe(0);
    expect((await get(sp, rec.recommendationId)).json().status).toBe("PENDING_SIGNOFF");
  });
});

describe("TC-032 visibility (D-13, SR-RECO-SHO, A-5) and TC-033 list filters / paging", () => {
  it("full view for DGP / IG / SP and the requesting analyst; station view (ISSUED only) for SDPO / CI / SHO; Krishna sees nothing", async () => {
    const d = freshSlot();
    const issued = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "EVENING" })).json();
    const pending = (await create(analyst, { districtPath: GNT, shiftDate: d, shift: "NIGHT" })).json();
    await sign(db, issued.outputId);
    expect((await issue(sp, issued.recommendationId)).statusCode).toBe(201);
    for (const who of [dgp, ig, sp, analyst]) {
      const g = await get(who, issued.recommendationId);
      expect([who.username, g.statusCode, g.json().areas.length]).toEqual([who.username, 200, 10]);
      expect(g.json().areas[0]).toHaveProperty("originalBeatOfficers");
      expect((await get(who, pending.recommendationId)).statusCode).toBe(200);
    }
    // SDPO GNT1 / CI GNT1A / SHO PS1: only the areas of their stations (PS1, PS17 under GNT1; PS1 under CI and SHO)
    const sd = (await get(sdpo, issued.recommendationId)).json();
    expect(new Set(sd.areas.map((a: { psCd: string }) => a.psCd))).toEqual(new Set([PS1_CD, PS17_CD]));
    const cv = (await get(ci, issued.recommendationId)).json();
    expect(new Set(cv.areas.map((a: { psCd: string }) => a.psCd))).toEqual(new Set([PS1_CD, PS17_CD]));
    expect(new Set((await get(sho1, issued.recommendationId)).json().areas.map((a: { psCd: string }) => a.psCd))).toEqual(new Set([PS1_CD]));
    for (const who of [sdpo, ci, sho1]) expect((await get(who, pending.recommendationId)).statusCode).toBe(404);
    expect((await get(spKrs, issued.recommendationId)).statusCode).toBe(404);
    expect((await list(spKrs, `shiftDate=${d}`)).json().items).toEqual([]);
    // analyst: own requests only — another analyst's or the scheduler's plan is not visible
    const other = await officer(app, "analyst", GNT, "an_gnt_b");
    expect((await get(other, issued.recommendationId)).statusCode).toBe(404);
    expect((await list(other, `shiftDate=${d}`)).json().items).toEqual([]);
    expect((await list(analystKrs, `shiftDate=${d}`)).json().items).toEqual([]);
    expect((await get(sp, "not-a-uuid")).statusCode).toBe(404);
  });

  it("status filter on the derived status; district filter outside scope → 403; SHO may filter by its own district; keyset pages without overlap", async () => {
    const dates = Array.from({ length: 20 }, () => freshDate());
    for (const [k, d] of dates.entries()) {
      for (const shift of ["MORNING", "EVENING", "NIGHT"] as const) {
        const p = await directPlan(db, { shiftDate: d, shift, expiresAt: atIst(d, 22), modelVersionId: kde.id });
        if (k % 4 === 0 && shift === "MORNING") await sign(db, p.outputId);
        if (k % 4 === 1 && shift === "MORNING") await sign(db, p.outputId, "REJECT");
      }
    }
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r = await list(sp, `limit=25${cursor ? `&cursor=${cursor}` : ""}`);
      expect(r.statusCode).toBe(200);
      for (const it of r.json().items) {
        expect(seen.has(it.recommendationId)).toBe(false);
        seen.add(it.recommendationId);
      }
      cursor = r.json().nextCursor;
      pages++;
    } while (cursor && pages < 100);
    expect(seen.size).toBeGreaterThanOrEqual(60);
    const signed = (await list(sp, "status=SIGNED&limit=200")).json().items;
    expect(signed.every((x: { status: string }) => x.status === "SIGNED")).toBe(true);
    expect(signed.filter((x: { shiftDate: string }) => dates.includes(x.shiftDate))).toHaveLength(5);
    expect((await list(sp, "status=REJECTED&limit=200")).json().items.filter((x: { shiftDate: string }) => dates.includes(x.shiftDate))).toHaveLength(5);
    const oneDay = (await list(sp, `shiftDate=${dates[3]}&shift=EVENING`)).json().items;
    expect(oneDay).toHaveLength(1);
    const out = await list(sp, `districtPath=${KRS}`);
    expect([out.statusCode, out.json().error]).toEqual([403, "OUT_OF_SCOPE"]);
    expect((await list(sho1, `districtPath=${GNT}`)).statusCode).toBe(200);
    expect((await list(sp, "cursor=bad%%")).statusCode).toBe(400);
    expect((await list(sp, "status=DRAFT")).statusCode).toBe(400);
  }, 60_000);
});

describe("TC-034 station-strength loader (D-6; synthetic, labelled)", () => {
  it("rows per station × 3 shifts; weight 2.0 → MORNING 12/2, NIGHT 9/2; weight 0.6 → 6/1, 5/1; idempotent; is_synthetic", async () => {
    const file = JSON.stringify({ nodes: [
      { level: "POLICE_STATION", cctns_ps_cd: "P18T0001", weight: 2.0 },
      { level: "POLICE_STATION", cctns_ps_cd: "P18T0002", weight: 0.6 },
      { level: "DISTRICT", code: "x" },
    ] });
    const { rows } = stationStrengthRows(file);
    const by = (ps: string, sh: string) => rows.find((r) => r.ps_cd === ps && r.shift === sh);
    expect(rows).toHaveLength(6);
    expect([by("P18T0001", "MORNING")?.beat_officers, by("P18T0001", "MORNING")?.vehicles, by("P18T0002", "MORNING")?.beat_officers, by("P18T0002", "MORNING")?.vehicles]).toEqual([12, 2, 6, 1]);
    expect([by("P18T0001", "NIGHT")?.beat_officers, by("P18T0001", "NIGHT")?.vehicles, by("P18T0002", "NIGHT")?.beat_officers, by("P18T0002", "NIGHT")?.vehicles]).toEqual([9, 2, 5, 1]);
    expect(() => stationStrengthRows(JSON.stringify({ nodes: [{ level: "DISTRICT" }] }))).toThrow();
    const { loadStationStrength } = await import("../../scripts/load-station-strength");
    const worker = workerPool(); // the loader runs as the worker login
    try {
      expect(await loadStationStrength(worker, file)).toEqual({ stations: 2, rows: 6 });
      const before = (await db.query("SELECT * FROM kavach.station_strength WHERE ps_cd LIKE 'P18T%' ORDER BY ps_cd, shift")).rows;
      expect(await loadStationStrength(worker, file)).toEqual({ stations: 2, rows: 6 });
      const after = (await db.query("SELECT * FROM kavach.station_strength WHERE ps_cd LIKE 'P18T%' ORDER BY ps_cd, shift")).rows;
      expect(after).toEqual(before);
      expect(after.every((r) => r.is_synthetic === true)).toBe(true);
    } finally {
      await worker.end();
    }
    expect(await count("SELECT count(*)::int AS n FROM kavach.station_strength WHERE ps_cd = $1", [PS1_CD])).toBe(3);
    await db.query("DELETE FROM kavach.station_strength WHERE ps_cd LIKE 'P18T%'");
  });
});

describe("routes: authentication and body strictness", () => {
  it("no session → 401 on all four; unknown keys / bad shift / bad date → 400", async () => {
    for (const [m, u] of [["POST", "/api/v1/recommendations"], ["GET", "/api/v1/recommendations"], ["GET", `/api/v1/recommendations/${randomUuid()}`], ["POST", `/api/v1/recommendations/${randomUuid()}/issue`]] as const) {
      const r = await app.inject({ method: m, url: u, ...(m === "POST" ? { payload: {} } : {}) });
      expect([u, r.statusCode]).toEqual([u, 401]);
    }
    const d = freshSlot();
    for (const body of [{ districtPath: GNT, shiftDate: d, shift: "EVENING", extra: 1 }, { districtPath: GNT, shiftDate: d, shift: "NOON" }, { districtPath: GNT, shiftDate: "2031-02-30", shift: "EVENING" }, { districtPath: "AP.X", shiftDate: d, shift: "EVENING" }]) {
      const r = await create(analyst, body);
      expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    }
    expect(await plansFor(d)).toBe(0);
  });
});
function randomUuid(): string {
  return "00000000-0000-4000-8000-" + randomBytes(6).toString("hex");
}
