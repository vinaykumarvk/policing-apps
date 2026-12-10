// TS-FR011-INT-01 data part (lld/FR-011-tests.md TC-015 unit, TC-016; D-1, D-2; SQL invariant "MV equals the view";
// LLD §9.6 worker jobs). TC-016 builds a SECOND empty kavach database in the throwaway container with the real migrate
// runner, so the MVs start unpopulated (WITH NO DATA) exactly as after a fresh deploy.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cellToParent, latLngToCell } from "h3-js";
import type { CctnsFirDetail } from "@puda/api-integrations";
import { buildFirEventRow } from "../events/enrich";
import { runMigrationManifest } from "@puda/api-core";
import { migrationManifest as kavachMigrations } from "../migration-manifest";
import { WORKER_JOBS } from "../worker/jobs";
import { kpiViewsRefreshJob } from "../alerts/rule-sweep-job";
import { poolFor, provisionEmptyKavachDb, type KavachTestDb } from "./db-env";
import { testDb } from "./helpers";
import { DAY, PS1, insertFirEvent, loadReference, owner as ownerPool, refreshKpi, resetFr011, workerPool } from "./fixtures/fr011";
import { MV_INVARIANT, invariantViolations } from "./fixtures/invariants";

let fresh: KavachTestDb;
let db: pg.Pool;

beforeAll(async () => {
  const shared = testDb();
  fresh = await provisionEmptyKavachDb(shared.adminBase, `kv_p16_${Date.now().toString(36)}`, shared.passwords);
  const pool = poolFor(fresh.migratorUrl, 2);
  try {
    await runMigrationManifest(pool, kavachMigrations, { log: () => undefined });
  } finally {
    await pool.end();
  }
  db = ownerPool();
  await loadReference(db);
}, 180_000);
afterAll(async () => {
  await db?.end();
});

async function as(url: string, sql: string) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await c.query(sql);
  } finally {
    await c.end();
  }
}

describe("analytics.refresh_kpi_views() (TC-016, D-2)", () => {
  it("unpopulated MVs: first call refreshes non-concurrently, the second concurrently; refresh log rows for both; the api login is refused", async () => {
    const pop = await as(fresh.migratorUrl, "SELECT matviewname, ispopulated FROM pg_matviews WHERE schemaname = 'analytics' AND matviewname IN ('mv_fir_kpi','mv_weekly_node_counts') ORDER BY 1");
    expect(pop.rows).toEqual([{ matviewname: "mv_fir_kpi", ispopulated: false }, { matviewname: "mv_weekly_node_counts", ispopulated: false }]);
    // CONCURRENTLY on an unpopulated MV would fail: success of the first call proves the non-concurrent branch
    const t1 = (await as(fresh.workerUrl, "SELECT analytics.refresh_kpi_views() AS t")).rows[0].t as Date;
    const t2 = (await as(fresh.workerUrl, "SELECT analytics.refresh_kpi_views() AS t")).rows[0].t as Date;
    expect(t2.getTime()).toBeGreaterThanOrEqual(t1.getTime());
    const log = await as(fresh.migratorUrl, "SELECT mv_name, refreshed_at FROM analytics.mv_refresh_log ORDER BY 1");
    expect(log.rows.map((r) => r.mv_name)).toEqual(["mv_fir_kpi", "mv_weekly_node_counts"]);
    expect(log.rows.every((r) => (r.refreshed_at as Date).getTime() === t2.getTime())).toBe(true);
    await expect(as(fresh.apiUrl, "SELECT analytics.refresh_kpi_views()")).rejects.toMatchObject({ code: "42501" });
    await expect(as(fresh.apiUrl, "REFRESH MATERIALIZED VIEW analytics.mv_fir_kpi")).rejects.toMatchObject({ code: "42501" });
  });

  it("the MV equals analytics.fir_current (latest version per FIR) after a refresh; the worker job refreshes", async () => {
    await resetFr011(db);
    const id = await insertFirEvent(db, { registeredAt: new Date(Date.now() - DAY), version: 1, head: "BOD_MUR" });
    await insertFirEvent(db, { firId: id, registeredAt: new Date(Date.now() - DAY), version: 2, head: "PRP_THF" });
    await insertFirEvent(db, { registeredAt: new Date(Date.now() - 2 * DAY) });
    const worker = workerPool();
    try {
      await kpiViewsRefreshJob.run({ pool: worker, log: { info: () => undefined, warn: () => undefined, error: () => undefined }, signal: new AbortController().signal });
    } finally {
      await worker.end();
    }
    expect((await db.query(MV_INVARIANT)).rowCount).toBe(0);
    const k = await db.query("SELECT record_version, crime_head_cd, top_head FROM analytics.mv_fir_kpi WHERE fir_id = $1", [id]);
    expect(k.rows).toEqual([{ record_version: 2, crime_head_cd: "PRP_THF", top_head: "PRP" }]);
    expect(await invariantViolations(db, true)).toEqual({});
    await refreshKpi(db);
  });

  it("LLD §9.6 / A-11: the four FR-011 jobs are registered with their intervals", () => {
    const byName = new Map(WORKER_JOBS.map((j) => [j.name, j]));
    expect([byName.get("kpi-views-refresh")?.intervalMs, byName.get("kpi-views-refresh")?.runOnStart]).toEqual([300_000, true]);
    expect([byName.get("alert-rule-sweep")?.intervalMs, byName.get("alert-rule-sweep")?.runOnStart]).toEqual([300_000, true]);
    expect([byName.get("anomaly-alerts")?.intervalMs, byName.get("anomaly-alerts")?.runOnStart]).toEqual([900_000, true]);
    expect([byName.get("alert-auto-close")?.intervalMs, byName.get("alert-auto-close")?.runOnStart]).toEqual([3_600_000, false]);
  });
});

describe("FR-009 consumer delta (TC-015 unit, F-014, D-1)", () => {
  const detail = (o: Partial<CctnsFirDetail["fir"]>, extra: Record<string, unknown> = {}): CctnsFirDetail => ({
    fir: { fir_id: 1, fir_reg_num: "X", ps_cd: "28140001", fir_reg_dt: "2026-11-01T10:00:00", occ_from_dt: null, occ_lat: 16.19, occ_long: 80.31, occ_geo_prec_cd: "O", fir_status_cd: "CS", record_version: 3, ...o },
    station: { ps_cd: "28140001", ps_lat: null, ps_long: null },
    crime_details: { crime_head_cd: "PRP_THF" },
    ...extra,
  });

  it("status, earliest final report (IST → UTC), sorted arrests (ARR and SUR), H3 r8 and its r7 parent", () => {
    const row = buildFirEventRow(
      detail({}, {
        arrests: [{ arrest_dt: "2026-11-05T09:00:00", arrest_type_cd: "SUR" }, { arrest_dt: "2026-11-02T23:30:00", arrest_type_cd: "ARR" }],
        final_reports: [{ report_dt: "2026-11-20T11:00:00" }, { report_dt: "2026-11-10T05:00:00" }],
      }),
      { node_path: PS1 },
    );
    expect(row.fir_status_cd).toBe("CS");
    expect(row.final_report_at_utc?.toISOString()).toBe("2026-11-09T23:30:00.000Z");
    expect(row.arrest_at_utc.map((d) => d.toISOString())).toEqual(["2026-11-02T18:00:00.000Z", "2026-11-05T03:30:00.000Z"]);
    expect(row.h3_r8).toBe(latLngToCell(16.19, 80.31, 8));
    expect(row.h3_r7).toBe(cellToParent(row.h3_r8 as string, 7));
  });

  it("NONE precision → no H3 cells; no reports / arrests → null / []", () => {
    const row = buildFirEventRow(detail({ occ_lat: null, occ_long: null, occ_geo_prec_cd: "N" }), { node_path: PS1 });
    expect(row).toMatchObject({ geo_precision: "NONE", h3_r7: null, h3_r8: null, final_report_at_utc: null, arrest_at_utc: [] });
  });
});
