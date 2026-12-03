// TS-FR011-INT-01 trends / anomalies / configuration part (lld/FR-011-tests.md TC-029..TC-035; Q-006, Q-008, OI-15, A-10).
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addDays, istWeekStart } from "../geo/time";
import {
  DAY, GNT, GNT1, KRS, KRS_PS_CD, PS1, PS1_CD, PS9_CD, as, buildFr011App, fakeCrimeHeads, insertFirEvent, loadReference, newModelVersion, officer,
  owner as ownerPool, refreshKpi, resetFr011, type Officer,
} from "./fixtures/fr011";

let db: pg.Pool;
let app: FastifyInstance;
let sp: Officer;
let sdpo: Officer;

beforeAll(async () => {
  db = ownerPool();
  await loadReference(db);
  app = await buildFr011App();
  sp = await officer(app, "sp", GNT, "sp_gnt");
  sdpo = await officer(app, "sdpo", GNT1, "sdpo_gnt1");
});
afterAll(async () => {
  await app?.close();
  await db?.end();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await resetFr011(db);
  fakeCrimeHeads.down = false;
});

const W1 = () => istWeekStart(new Date());

async function forecastAndStl(): Promise<string> {
  const v = await newModelVersion(db, "forecast_sarima");
  for (let k = 1; k <= 10; k++) {
    await db.query(
      "INSERT INTO analytics.trend_component (model_version_id, node_path, crime_head_cd, week_start, fir_count, trend, seasonal, resid) VALUES ($1, $2::ltree, 'PRP', $3, $4, 5.5, 0.25, -0.75)",
      [v, GNT, addDays(W1(), -7 * k), 6 + k],
    );
  }
  for (let k = 0; k < 6; k++) {
    await db.query(
      "INSERT INTO analytics.forecast_result (model_version_id, district_path, crime_head_cd, week_start, predicted, lower_80, upper_80) VALUES ($1, $2::ltree, 'PRP', $3, 9, 7, 11)",
      [v, GNT, addDays(W1(), 7 * k)],
    );
  }
  return v;
}

describe("GET /api/v1/analytics/trends (TC-029..TC-031)", () => {
  it("TC-029 district with STL: components per week, 4 forecast rows, OWN_DISTRICT", async () => {
    const v = await forecastAndStl();
    const r = await as(app, sp, "GET", `/api/v1/analytics/trends?nodePath=${GNT}&crimeHead=PRP&weeks=12`);
    expect(r.statusCode, r.body).toBe(200);
    const b = r.json();
    expect(b.weeks).toHaveLength(12);
    expect(b.weeks[b.weeks.length - 1]).toMatchObject({ weekStart: addDays(W1(), -7), count: 7, trend: 5.5, seasonal: 0.25, resid: -0.75 });
    expect(b.weeks[0]).toMatchObject({ count: 0 }); // weeks without STL rows filled with 0
    expect(b.forecast).toHaveLength(4);
    expect(b.forecast[0]).toEqual({ weekStart: W1(), predicted: 9, lower80: 7, upper80: 11 });
    expect(b.forecastScope).toMatchObject({ level: "OWN_DISTRICT", districtPath: GNT, labelKey: "dashboard.forecast_label" });
    expect(b.provenance).toMatchObject({ datasetProvenance: "synthetic", modelVersionId: v, stale: false });
  });

  it("TC-030 below district: weekly per-station sums under the node (zeros filled), null components, containing-district forecast with names", async () => {
    await forecastAndStl();
    const wk = addDays(W1(), -14);
    for (let i = 0; i < 3; i++) await insertFirEvent(db, { registeredAt: new Date(Date.parse(`${wk}T10:00:00+05:30`) + i * 3_600_000), head: i === 2 ? "PRP_BUR" : "PRP_THF" });
    await insertFirEvent(db, { registeredAt: new Date(Date.parse(`${wk}T10:00:00+05:30`)), head: "BOD_MUR" });
    await insertFirEvent(db, { registeredAt: new Date(Date.parse(`${wk}T10:00:00+05:30`)), node: `${GNT}.sdv_281402.cir_28140201.ps_28140002`, psCd: PS9_CD });
    await refreshKpi(db);
    const b = (await as(app, sdpo, "GET", `/api/v1/analytics/trends?nodePath=${GNT1}&crimeHead=PRP&weeks=8`)).json();
    expect(b.weeks).toHaveLength(8);
    expect(b.weeks.find((w: { weekStart: string }) => w.weekStart === wk)).toEqual({ weekStart: wk, count: 3, trend: null, seasonal: null, resid: null });
    expect(b.weeks.reduce((s: number, w: { count: number }) => s + w.count, 0)).toBe(3);
    expect(b.forecastScope).toMatchObject({ level: "CONTAINING_DISTRICT", districtPath: GNT, districtNameEn: "Guntur", labelKey: "dashboard.forecast_district_only" });
    expect(b.forecastScope.districtNameTe).toBeTruthy();
    expect(b.forecast).toHaveLength(4);
  });

  it("TC-031 leaf head → MV counts, no forecast; state without a serving model → MV counts, NONE", async () => {
    await forecastAndStl();
    const leaf = (await as(app, sp, "GET", `/api/v1/analytics/trends?nodePath=${GNT}&crimeHead=PRP_THF&weeks=8`)).json();
    expect(leaf.weeks.every((w: { trend: unknown }) => w.trend === null)).toBe(true);
    expect(leaf).toMatchObject({ forecast: [], forecastScope: { level: "NONE", labelKey: "dashboard.forecast_none" } });
    await resetFr011(db);
    const dgp = await officer(app, "dgp", "ap");
    const st = (await as(app, dgp, "GET", "/api/v1/analytics/trends?nodePath=ap&crimeHead=PRP")).json();
    expect(st.weeks).toHaveLength(104);
    expect(st).toMatchObject({ forecast: [], forecastScope: { level: "NONE" }, provenance: { modelVersionId: null } });
    expect((await as(app, sp, "GET", `/api/v1/analytics/trends?nodePath=${GNT}&crimeHead=ZZZ`)).statusCode).toBe(400);
    expect((await as(app, sp, "GET", `/api/v1/analytics/trends?nodePath=${GNT}&crimeHead=PRP&weeks=7`)).statusCode).toBe(400);
    expect((await as(app, sp, "GET", `/api/v1/analytics/trends?nodePath=${KRS}&crimeHead=PRP`)).json().error).toBe("OUT_OF_SCOPE");
  });

  it("TC-032 IST week boundary: an FIR at 2025-01-05T18:31Z belongs to the week of 2025-01-06", async () => {
    expect(istWeekStart(new Date("2025-01-05T18:31:00Z"))).toBe("2025-01-06");
    expect(istWeekStart(new Date("2025-01-05T18:29:00Z"))).toBe("2024-12-30");
    await insertFirEvent(db, { registeredAt: new Date("2025-01-05T18:31:00Z") });
    await refreshKpi(db);
    const r = await db.query("SELECT week_start::text AS w FROM analytics.mv_weekly_node_counts WHERE node_path = $1::ltree", [PS1]);
    expect(r.rows.map((x) => x.w)).toEqual(["2025-01-06"]);
  });
});

describe("GET /api/v1/analytics/anomalies (TC-033)", () => {
  it("only stations in the area and scope; week desc, score desc; cursor pages without overlap", async () => {
    const v = await newModelVersion(db, "anomaly_iforest");
    const w = W1();
    const rows: Array<[string, string, string, number]> = [
      [PS1_CD, "PRP", w, 0.9], [PS1_CD, "BOD", w, 0.7], [PS1_CD, "PRP", addDays(w, -7), 0.95],
      [PS9_CD, "PRP", w, 0.99], [KRS_PS_CD, "PRP", w, 0.99],
    ];
    for (const [ps, h, wk, s] of rows) {
      await db.query("INSERT INTO analytics.anomaly_result (model_version_id, ps_cd, crime_head_cd, week_start, score, is_anomaly) VALUES ($1, $2, $3, $4, $5, true)", [v, ps, h, wk, s]);
    }
    const p1 = (await as(app, sdpo, "GET", `/api/v1/analytics/anomalies?areaPath=${GNT1}&limit=2`)).json();
    expect(p1.items).toEqual([
      { psCd: PS1_CD, crimeHeadCd: "PRP", weekStart: w, score: 0.9, isAnomaly: true },
      { psCd: PS1_CD, crimeHeadCd: "BOD", weekStart: w, score: 0.7, isAnomaly: true },
    ]);
    expect(p1.provenance).toMatchObject({ datasetProvenance: "synthetic", modelVersionId: v });
    const p2 = (await as(app, sdpo, "GET", `/api/v1/analytics/anomalies?areaPath=${GNT1}&limit=2&cursor=${p1.nextCursor}`)).json();
    expect(p2.items).toEqual([{ psCd: PS1_CD, crimeHeadCd: "PRP", weekStart: addDays(w, -7), score: 0.95, isAnomaly: true }]);
    expect(p2.nextCursor).toBeNull();
    expect((await as(app, sdpo, "GET", `/api/v1/analytics/anomalies?areaPath=${GNT}`)).json().error).toBe("OUT_OF_SCOPE");
    const spAll = (await as(app, sp, "GET", `/api/v1/analytics/anomalies?areaPath=${GNT}`)).json();
    expect(spAll.items).toHaveLength(4);
    expect((await as(app, sp, "GET", `/api/v1/analytics/anomalies?areaPath=${GNT}&fromWeek=2024-01-01&toWeek=2025-06-01`)).statusCode).toBe(400);
  });
});

describe("configuration reads (TC-034, TC-035)", () => {
  it("TC-034 crime heads: en/te names; stale cache served when the DB is down; no cache → 503 CCTNS_DB_UNAVAILABLE + Retry-After", async () => {
    let r = await as(app, sp, "GET", "/api/v1/kavach/crime-heads");
    expect(r.statusCode).toBe(200);
    expect(r.json().items[0]).toMatchObject({ code: "BOD", nameEn: "Offences against body", parentCode: null });
    expect(r.json().items[0].nameTe).toBeTruthy();
    fakeCrimeHeads.down = true;
    // cached copy: still answered (fresh within TTL, and stale after it)
    r = await as(app, sp, "GET", "/api/v1/kavach/crime-heads");
    expect(r.statusCode).toBe(200);
    const fresh = await buildFr011App();
    try {
      const who = await officer(fresh, "sp", GNT);
      r = await as(fresh, who, "GET", "/api/v1/kavach/crime-heads");
      expect([r.statusCode, r.json().error, r.headers["retry-after"]]).toEqual([503, "CCTNS_DB_UNAVAILABLE", "30"]);
    } finally {
      await fresh.close();
    }
  });

  it("TC-034 stale copy after the TTL when the source fails", async () => {
    let now = Date.now();
    const clocked = await buildFr011App({}, { now: () => new Date(now) });
    try {
      const who = await officer(clocked, "sp", GNT);
      expect((await as(clocked, who, "GET", "/api/v1/kavach/crime-heads")).statusCode).toBe(200);
      fakeCrimeHeads.down = true;
      now += 3_600_000;
      const r = await as(clocked, who, "GET", "/api/v1/kavach/crime-heads");
      expect(r.statusCode).toBe(200);
      expect(r.json().items).toHaveLength(5);
    } finally {
      await clocked.close();
    }
  });

  it("TC-035 hierarchy nodes: in-scope only, with bbox; `under` outside scope 403; % and _ matched literally", async () => {
    let r = await as(app, sdpo, "GET", "/api/v1/kavach/hierarchy/nodes?q=PS%2001");
    expect(r.statusCode, r.body).toBe(200);
    const items = r.json().items as Array<{ nodePath: string; level: string; bbox: number[] | null }>;
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((x) => x.nodePath.startsWith(GNT1))).toBe(true);
    const self = (await as(app, sdpo, "GET", `/api/v1/kavach/hierarchy/nodes?under=${GNT1}&limit=1`)).json().items[0];
    expect(self).toMatchObject({ nodePath: GNT1, level: "SUB_DIVISION", nameEn: "Guntur Sub-Division 1" });
    expect(self.bbox).toEqual([80.2, 16.1, 80.4, 16.3]);
    r = await as(app, sdpo, "GET", `/api/v1/kavach/hierarchy/nodes?under=${KRS}`);
    expect([r.statusCode, r.json().error]).toEqual([403, "OUT_OF_SCOPE"]);
    expect((await as(app, sp, "GET", "/api/v1/kavach/hierarchy/nodes?q=1%25")).json().items).toEqual([]);
    expect((await as(app, sp, "GET", "/api/v1/kavach/hierarchy/nodes?q=P_")).json().items).toEqual([]);
    expect((await as(app, sp, "GET", "/api/v1/kavach/hierarchy/nodes?level=POLICE_STATION&limit=200")).json().items.every((x: { level: string }) => x.level === "POLICE_STATION")).toBe(true);
    expect((await as(app, await officer(app, "platform_administrator", "ap"), "GET", "/api/v1/kavach/hierarchy/nodes")).statusCode).toBe(403);
    void DAY;
  });
});
