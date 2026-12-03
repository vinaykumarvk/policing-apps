// FR-012 expiry + kavach grants (LLD FR-012 §6, D-6, D-12, D-15; FR-012-tests TC-016 queue path, TC-036 kavach job, TC-052;
// AC-012-5, AT-FR012-20 generic variant — the patrol shift-end variant is re-run in P18). Real kavach DB: the worker job runs
// as kavach_worker, the routes as kavach_api (CAV-B05); CAV-B09: kavach_api cannot read analytics.risk_score.
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createJobRegistry, type WorkerLogger } from "../worker/job-registry";
import { WORKER_JOBS } from "../worker/jobs";
import { AI_OUTPUT_EXPIRE_INTERVAL_MS, aiOutputExpireJob } from "../signoff/expiry-job";
import { buildTestApp, platformKeys, testDb, type Platform } from "./helpers";
import { BASIS, N, officer, posting, raiseIn } from "./helpers/signoff";

let platform: Platform;
let app: FastifyInstance;
let owner: pg.Pool;
let worker: pg.Pool;
let api: pg.Pool;
const logs: string[] = [];
const log: WorkerLogger = { info: (m) => void logs.push(m), warn: (m) => void logs.push(m), error: (m) => void logs.push(m) };

beforeAll(async () => {
  const db = testDb();
  platform = await platformKeys();
  app = await buildTestApp(platform);
  await app.ready();
  owner = new pg.Pool({ connectionString: db.migratorUrl, max: 3 });
  worker = new pg.Pool({ connectionString: db.workerUrl, max: 3 });
  api = new pg.Pool({ connectionString: db.apiUrl, max: 3 });
});
afterAll(async () => {
  await app?.close();
  await owner?.end();
  await worker?.end();
  await api?.end();
});

const dbSoon = async (s: number) => (await owner.query(`SELECT now() + make_interval(secs => $1) AS t`, [s])).rows[0].t as Date;
const status = async (id: string) => (await owner.query("SELECT status FROM ai_output WHERE output_id = $1", [id])).rows[0].status as string;

describe("ai-output-expire worker job (TC-036 kavach part, D-12)", () => {
  it("is registered in WORKER_JOBS: every 300 000 ms, first run on start", () => {
    const job = WORKER_JOBS.find((j) => j.name === "ai-output-expire");
    expect(job).toBe(aiOutputExpireJob);
    expect([job?.intervalMs, job?.runOnStart]).toEqual([AI_OUTPUT_EXPIRE_INTERVAL_MS, true]);
    expect(AI_OUTPUT_EXPIRE_INTERVAL_MS).toBe(300_000);
  });

  it("as kavach_worker: 2 past-expiry outputs EXPIRED, the live one pending; audit ai_output.expire {expired: 2}; a second run expires nothing", async () => {
    // earlier suites may have left due rows: sweep them first so the count below is exact
    await aiOutputExpireJob.run({ pool: worker, log, signal: new AbortController().signal });
    const t = await dbSoon(1);
    const e1 = await raiseIn(owner, "kavach", "PATROL_RECOMMENDATION", `${N.GNT}.x036`, "a36", { expiresAt: t });
    const e2 = await raiseIn(owner, "kavach", "PATROL_RECOMMENDATION", `${N.GNT}.x036`, "a36", { expiresAt: t });
    const live = await raiseIn(owner, "kavach", "PATROL_RECOMMENDATION", `${N.GNT}.x036`, "a36", { expiresAt: await dbSoon(3600) });
    await new Promise((r) => setTimeout(r, 1500));
    const before = Number((await owner.query("SELECT count(*) AS n FROM kavach.audit_event WHERE action = 'ai_output.expire'")).rows[0].n);
    // through the FR-009 registry (advisory lock 'kavach.job.ai-output-expire'): two concurrent ticks → one sweep of 2
    const ac = new AbortController();
    const regs = [createJobRegistry({ pool: worker, log, signal: ac.signal }), createJobRegistry({ pool: worker, log, signal: ac.signal })];
    for (const reg of regs) {
      reg.register(aiOutputExpireJob);
      reg.start(); // runOnStart → both tick at once; the advisory lock lets one of them sweep
    }
    const done = () => regs.every((reg) => {
      const s = reg.status()["ai-output-expire"];
      return s.runs + s.skipped >= 1 && !s.running;
    });
    for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 50));
    for (const reg of regs) await reg.stop();
    expect(done()).toBe(true);
    expect([await status(e1), await status(e2), await status(live)]).toEqual(["EXPIRED", "EXPIRED", "PENDING_REVIEW"]);
    const rows = await owner.query(
      "SELECT actor_user_id, resource, outcome, detail FROM kavach.audit_event WHERE action = 'ai_output.expire' ORDER BY audit_id DESC LIMIT 1",
    );
    expect(Number((await owner.query("SELECT count(*) AS n FROM kavach.audit_event WHERE action = 'ai_output.expire'")).rows[0].n) - before).toBe(1);
    expect(rows.rows[0]).toEqual({ actor_user_id: "system:ai-output-expire", resource: "ai_output", outcome: "ALLOWED", detail: { expired: 2 } });
    await aiOutputExpireJob.run({ pool: worker, log, signal: ac.signal });
    expect(Number((await owner.query("SELECT count(*) AS n FROM kavach.audit_event WHERE action = 'ai_output.expire'")).rows[0].n) - before).toBe(1);
    ac.abort();
  });
});

describe("AT-FR012-20 (generic) / TC-016 queue path: a late sign-off is refused and the output reads EXPIRED at once (D-6)", () => {
  it("control signed before expiry; sign after expiry → 409 AI_SIGNOFF_EXPIRED; GET shows EXPIRED; excluded from the pending queue", async () => {
    const ig = await officer(app, platform, "ig_x016", [posting(`${N.GNT}.x016`, "IGP", 5)], ["range_ig"]);
    const late = await raiseIn(owner, "kavach", "PATROL_RECOMMENDATION", `${N.GNT}.x016`, "a16", { expiresAt: await dbSoon(2) });
    const control = await raiseIn(owner, "kavach", "PATROL_RECOMMENDATION", `${N.GNT}.x016`, "a16", { expiresAt: await dbSoon(2) });
    const ok = await app.inject({ method: "POST", url: `/api/v1/signoff/queue/kavach/${control}/signoff`, headers: { cookie: ig.cookie }, payload: { decision: "CONCUR", basis: BASIS } });
    expect(ok.statusCode).toBe(201);
    await new Promise((r) => setTimeout(r, 2500));
    const queue = await app.inject({ method: "GET", url: "/api/v1/signoff/queue?app=kavach", headers: { cookie: ig.cookie } });
    expect(queue.json().items.map((x: { outputId: string }) => x.outputId)).not.toContain(late);
    const r = await app.inject({ method: "POST", url: `/api/v1/signoff/queue/kavach/${late}/signoff`, headers: { cookie: ig.cookie }, payload: { decision: "CONCUR", basis: BASIS } });
    expect([r.statusCode, r.json().error]).toEqual([409, "AI_SIGNOFF_EXPIRED"]);
    expect(await status(late)).toBe("EXPIRED");
    const item = await app.inject({ method: "GET", url: `/api/v1/signoff/queue/kavach/${late}`, headers: { cookie: ig.cookie } });
    expect(item.json()).toMatchObject({ status: "EXPIRED", signoff: null });
    expect(Number((await owner.query("SELECT count(*) AS n FROM ai_signoff WHERE output_id = $1", [late])).rows[0].n)).toBe(0);
  });
});

describe("TC-052 CAV-B09 grants (kavach_api / kavach_worker) and migration 012", () => {
  it("api login: SELECT analytics.risk_score → 42501; SELECT v_risk_score_usable allowed; worker login: UPDATE risk_score.output_id allowed (rolled back)", async () => {
    let code = "";
    try {
      await api.query("SELECT * FROM analytics.risk_score LIMIT 1");
    } catch (e) {
      code = (e as { code?: string }).code ?? "";
    }
    expect(code).toBe("42501");
    await expect(api.query("SELECT * FROM analytics.v_risk_score_usable LIMIT 1")).resolves.toBeDefined();
    const c = await worker.connect();
    try {
      await c.query("BEGIN");
      await expect(c.query("UPDATE analytics.risk_score SET output_id = output_id WHERE false")).resolves.toBeDefined();
      let wcode = "";
      try {
        await c.query("SAVEPOINT s");
        await c.query("UPDATE analytics.risk_score SET score = 0 WHERE false");
      } catch (e) {
        wcode = (e as { code?: string }).code ?? "";
        await c.query("ROLLBACK TO SAVEPOINT s");
      }
      expect(wcode).toBe("42501"); // worker may set output_id only
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });

  it("012_runtime_roles_fr012.sql is recorded; the runtime logins are members of their groups and of ai_signoff_runtime", async () => {
    const m = await owner.query("SELECT 1 FROM _migrations WHERE filename LIKE '%012_runtime_roles_fr012.sql'");
    expect(m.rowCount).toBe(1);
    const r = await owner.query(
      `SELECT pg_has_role('kavach_api', 'kavach_api_runtime', 'USAGE') AS api, pg_has_role('kavach_worker', 'kavach_worker_runtime', 'USAGE') AS worker,
              pg_has_role('kavach_api', 'ai_signoff_runtime', 'USAGE') AS api_gate, pg_has_role('kavach_worker', 'ai_signoff_runtime', 'USAGE') AS worker_gate,
              pg_has_role('kavach_analytics', 'ai_signoff_runtime', 'USAGE') AS analytics_gate,
              pg_has_role('kavach_api', 'ai_signoff_signer', 'USAGE') AS api_signer, pg_has_role('kavach_worker', 'ai_signoff_signer', 'USAGE') AS worker_signer`,
    );
    expect(r.rows[0]).toEqual({ api: true, worker: true, api_gate: true, worker_gate: true, analytics_gate: false, api_signer: true, worker_signer: false });
    // AM-012-1: the worker login can never sign
    let code = '';
    try {
      await worker.query("insert into ai_signoff (output_id, signer_user_id, signer_rank, signer_rank_level, signer_designation, signer_node_path, decision, basis) values (gen_random_uuid(), 'sp1', 'SP', 4, 'SP', 'ap', 'CONCUR', 'independent review of the record done')");
    } catch (e) {
      code = (e as { code?: string }).code ?? '';
    }
    expect(code).toBe('42501');
  });
});
