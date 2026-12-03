// TS-FR011-INT-01 dashboard part (lld/FR-011-tests.md TC-016..TC-028; AT-FR011-09/10; CAV-002; SR-DASHBOARD-LEVEL; D-12..D-14).
// Real throwaway kavach DB; KPI values are compared with hand SQL over analytics.fir_current (ground truth, not the MV).
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signOffAndApply } from "@puda/ai-signoff";
import { KPI_SETS, type DashboardLevel } from "../dashboards/kpi-sets";
import { computeNodeTiles, createTileCache } from "../dashboards/kpis";
import { addDays, currentShift, istDate, periodToUtc } from "../geo/time";
import { KAVACH_MODIFY_VALIDATORS } from "../signoff/modify-validators";
import { KAVACH_REGISTRY } from "../signoff/registry";
import { BASIS, raiseIn } from "./helpers/signoff";
import {
  CI_GNT1A, DAY, GNT, GNT1, HOUR, KRS, KRS_PS, KRS_PS_CD, PS1, PS1_CD, PS17, PS17_CD, PS9, PS9_CD, RANGE, as, buildFr011App, insertFirEvent, loadReference,
  newModelVersion, officer, owner as ownerPool, refreshKpi, resetFr011, type Officer,
} from "./fixtures/fr011";

let db: pg.Pool;
let app: FastifyInstance;
let sp: Officer;

const LEVEL_OF: Record<DashboardLevel, [string, string]> = {
  STATE: ["dgp", "ap"],
  RANGE: ["range_ig", RANGE],
  DISTRICT: ["sp", GNT],
  SUB_DIVISION: ["sdpo", GNT1],
  CIRCLE: ["ci", CI_GNT1A],
  POLICE_STATION: ["sho", PS1],
};

beforeAll(async () => {
  db = ownerPool();
  await loadReference(db);
  app = await buildFr011App();
  sp = await officer(app, "sp", GNT, "sp_gnt");
});
afterAll(async () => {
  await app?.close();
  await db?.end();
  vi.unstubAllEnvs();
});
beforeEach(async () => resetFr011(db));

async function seed(): Promise<void> {
  const now = Date.now();
  const sites: Array<[string, string, number, number]> = [[PS1, PS1_CD, 80.31, 16.19], [PS17, PS17_CD, 80.33, 16.2], [PS9, PS9_CD, 80.5, 16.3], [KRS_PS, KRS_PS_CD, 81.1, 16.2]];
  let i = 0;
  for (const [node, psCd, lon, lat] of sites) {
    for (let k = 0; k < 12; k++, i++) {
      const reg = new Date(now - (k * 9 + (i % 5)) * DAY - 3 * HOUR);
      await insertFirEvent(db, {
        registeredAt: reg, node, psCd, lon: lon + k * 0.001, lat,
        head: ["PRP_THF", "PRP_BUR", "BOD_MUR"][k % 3],
        precision: k % 7 === 0 ? "NONE" : k % 5 === 0 ? "STATION" : "OCCURRENCE",
        finalReportAt: k % 4 === 0 ? new Date(reg.getTime() + 20 * DAY) : null,
        arrests: k % 3 === 0 ? [new Date(reg.getTime() + 2 * DAY), new Date(reg.getTime() + 40 * DAY)] : [],
      });
    }
  }
  await refreshKpi(db);
}

async function truth(node: string, from: string, to: string) {
  const { F, T } = periodToUtc(from, to);
  const P = new Date(F.getTime() - (T.getTime() - F.getTime()));
  const r = await db.query(
    `SELECT count(*) FILTER (WHERE registered_at_utc >= $2 AND registered_at_utc < $3)::int AS fir,
            count(*) FILTER (WHERE registered_at_utc <= $3::timestamptz - interval '60 days' AND (final_report_at_utc IS NULL OR final_report_at_utc > $3))::int AS p60,
            count(*) FILTER (WHERE registered_at_utc <= $3::timestamptz - interval '90 days' AND (final_report_at_utc IS NULL OR final_report_at_utc > $3))::int AS p90,
            count(*) FILTER (WHERE geo_precision = 'NONE' AND registered_at_utc >= $2 AND registered_at_utc < $3)::int AS none,
            (SELECT count(*) FROM analytics.fir_current c, unnest(c.arrest_at_utc) a WHERE c.node_path <@ $1::ltree AND a >= $2 AND a < $3)::int AS arrests,
            count(*) FILTER (WHERE registered_at_utc >= $4 AND registered_at_utc < $2)::int AS fir_prev
       FROM analytics.fir_current WHERE node_path <@ $1::ltree`,
    [node, F, T, P],
  );
  return r.rows[0];
}

const tileOf = (body: { tiles: Array<{ kpi: string; value: unknown; baseline: unknown }> }, k: string) => body.tiles.find((t) => t.kpi === k);

describe("dashboards per level (TC-017, TC-018, AT-FR011-09/10, CAV-002)", () => {
  it("each role gets its level's KPI set in order with labelKeys; counts equal hand SQL over fir_current; synthetic provenance", async () => {
    await seed();
    const to = istDate(new Date());
    const from = addDays(to, -89);
    for (const [level, [role, node]] of Object.entries(LEVEL_OF) as Array<[DashboardLevel, [string, string]]>) {
      const who = await officer(app, role, node);
      const r = await as(app, who, "GET", `/api/v1/dashboards/${level}?nodePath=${node}&from=${from}&to=${to}`);
      expect([level, r.statusCode], r.body).toEqual([level, 200]);
      const body = r.json();
      expect(body.tiles.map((t: { kpi: string }) => t.kpi)).toEqual(KPI_SETS[level]);
      expect(body.tiles.map((t: { labelKey: string }) => t.labelKey)).toEqual(KPI_SETS[level].map((k) => `dashboard.kpi.${k.toLowerCase()}`));
      expect(body.provenance.datasetProvenance).toBe("synthetic");
      const t = await truth(node, from, to);
      expect([level, tileOf(body, "FIR_COUNT")?.value, tileOf(body, "FIR_COUNT")?.baseline]).toEqual([level, t.fir, t.fir_prev]);
      if (KPI_SETS[level].includes("PENDENCY_60")) expect(tileOf(body, "PENDENCY_60")?.value).toBe(t.p60);
      expect(tileOf(body, "PENDENCY_90")?.value).toBe(t.p90);
      expect(tileOf(body, "ARRESTS")?.value).toBe(t.arrests);
      if (KPI_SETS[level].includes("GEO_UNRESOLVED")) expect(tileOf(body, "GEO_UNRESOLVED")?.value).toBe(t.none);
      const mix = tileOf(body, "CRIME_HEAD_MIX")?.value as { total: number; items: Array<{ share: number }> };
      expect(mix.total).toBe(t.fir);
      expect(mix.items.length).toBeLessThanOrEqual(5);
    }
  });
});

describe("level and scope rules (TC-019, TC-020, SR-DASHBOARD-LEVEL, VAL-011)", () => {
  it("higher or foreign node 403 OUT_OF_SCOPE; level ≠ node level 400; commissionerate opens as RANGE", async () => {
    let r = await as(app, sp, "GET", "/api/v1/dashboards/STATE?nodePath=ap");
    expect([r.statusCode, r.json().error]).toEqual([403, "OUT_OF_SCOPE"]);
    r = await as(app, sp, "GET", `/api/v1/dashboards/DISTRICT?nodePath=${KRS}`);
    expect([r.statusCode, r.json().error]).toEqual([403, "OUT_OF_SCOPE"]);
    r = await as(app, sp, "GET", `/api/v1/dashboards/DISTRICT?nodePath=${GNT1}`);
    expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    const dgp = await officer(app, "dgp", "ap");
    r = await as(app, dgp, "GET", "/api/v1/dashboards/RANGE?nodePath=ap.cpt_vjwd");
    expect(r.statusCode, r.body).toBe(200);
    expect((await as(app, await officer(app, "analyst", GNT), "GET", `/api/v1/dashboards/DISTRICT?nodePath=${GNT}`)).json().error).toBe("FORBIDDEN");
  });

  it("from > to and a 366-day period → 400", async () => {
    const to = istDate(new Date());
    expect((await as(app, sp, "GET", `/api/v1/dashboards/DISTRICT?nodePath=${GNT}&from=${to}&to=${addDays(to, -1)}`)).statusCode).toBe(400);
    expect((await as(app, sp, "GET", `/api/v1/dashboards/DISTRICT?nodePath=${GNT}&from=${addDays(to, -365)}&to=${to}`)).statusCode).toBe(400);
    expect((await as(app, sp, "GET", `/api/v1/dashboards/DISTRICT?nodePath=${GNT}&from=${addDays(to, -364)}&to=${to}`)).statusCode).toBe(200);
  });
});

describe("KPI definitions (TC-021..TC-027)", () => {
  const ctx = (level: DashboardLevel, node: string, from: string, to: string, now = new Date()) => {
    const { F, T } = periodToUtc(from, to);
    return { pool: db, level, node, F, T, P: new Date(F.getTime() - (T.getTime() - F.getTime())), now, scope: [node], warn: () => undefined };
  };

  it("TC-021 pendency as of T (and baseline as of F)", async () => {
    const to = istDate(new Date());
    const from = addDays(to, -29);
    const { F, T } = periodToUtc(from, to);
    await insertFirEvent(db, { registeredAt: new Date(T.getTime() - 70 * DAY) });
    await insertFirEvent(db, { registeredAt: new Date(T.getTime() - 95 * DAY), finalReportAt: new Date(T.getTime() - 10 * DAY) });
    await insertFirEvent(db, { registeredAt: new Date(T.getTime() - 95 * DAY), finalReportAt: new Date(T.getTime() + DAY) });
    await refreshKpi(db);
    const tiles = await computeNodeTiles(ctx("POLICE_STATION", PS1, from, to), ["PENDENCY_60", "PENDENCY_90"]);
    expect(tiles.get("PENDENCY_60")?.value).toBe(2);
    expect(tiles.get("PENDENCY_90")?.value).toBe(1);
    // as of F (30 days earlier): the T−70 FIR is 40 days old (not pending 60), both T−95 FIRs are 65 days old and open
    expect(tiles.get("PENDENCY_60")?.baseline).toBe(2);
    expect(tiles.get("PENDENCY_90")?.baseline).toBe(0);
    expect(F < T).toBe(true);
  });

  it("TC-022 arrests attributed by FIR node; only timestamps in [F, T); baseline previous window", async () => {
    const to = istDate(new Date());
    const from = addDays(to, -9);
    const { F } = periodToUtc(from, to);
    await insertFirEvent(db, { registeredAt: new Date(F.getTime() - 30 * DAY), arrests: [new Date(F.getTime() + DAY), new Date(F.getTime() + 2 * DAY), new Date(F.getTime() - 3 * DAY), new Date(F.getTime() - 20 * DAY)] });
    await refreshKpi(db);
    const tiles = await computeNodeTiles(ctx("POLICE_STATION", PS1, from, to), ["ARRESTS"]);
    expect(tiles.get("ARRESTS")).toEqual({ value: 2, baseline: 1 });
  });

  it("TC-023 no APPROVED anomaly / forecast version and no DBSCAN batch → null tiles, still 200", async () => {
    await seed();
    const r = await as(app, sp, "GET", `/api/v1/dashboards/DISTRICT?nodePath=${GNT}`);
    expect(r.statusCode).toBe(200);
    for (const k of ["ANOMALIES", "FORECAST_4W", "HOTSPOTS_ACTIVE"]) expect([k, tileOf(r.json(), k)?.value]).toEqual([k, null]);
  });

  it("TC-024 FORECAST_4W scope: own district, containing district, sum of districts with null bounds", async () => {
    await seed();
    const v = await newModelVersion(db, "forecast_sarima");
    const { istWeekStart } = await import("../geo/time");
    const w0 = istWeekStart(new Date());
    for (const d of [GNT, KRS]) {
      for (let k = 0; k < 6; k++) {
        await db.query(
          "INSERT INTO analytics.forecast_result (model_version_id, district_path, crime_head_cd, week_start, predicted, lower_80, upper_80) VALUES ($1, $2::ltree, 'PRP', $3, $4, $5, $6)",
          [v, d, addDays(w0, 7 * k), 10 + k, 8 + k, 12 + k],
        );
      }
    }
    const to = istDate(new Date());
    const from = addDays(to, -120);
    const dist = (await computeNodeTiles(ctx("DISTRICT", GNT, from, to), ["FORECAST_4W"])).get("FORECAST_4W")?.value as { scope: string; districtPath: string; weeks: Array<{ weekStart: string; lower80: number | null }>; crimeHead: string };
    expect(dist).toMatchObject({ scope: "OWN_DISTRICT", districtPath: GNT, crimeHead: "PRP" });
    expect(dist.weeks.map((w) => w.weekStart)).toEqual([0, 1, 2, 3].map((k) => addDays(w0, 7 * k)));
    const sub = (await computeNodeTiles(ctx("SUB_DIVISION", GNT1, from, to), ["FORECAST_4W"])).get("FORECAST_4W")?.value as { scope: string; districtPath: string };
    expect(sub).toMatchObject({ scope: "CONTAINING_DISTRICT", districtPath: GNT });
    const state = (await computeNodeTiles(ctx("STATE", "ap", from, to), ["FORECAST_4W"])).get("FORECAST_4W")?.value as { scope: string; weeks: Array<{ predicted: number; lower80: null }> };
    expect(state.scope).toBe("SUM_OF_DISTRICTS");
    expect(state.weeks[0]).toMatchObject({ predicted: 20, lower80: null, upper80: null });
  });

  it("TC-025 PENDING_SIGNOFFS passes countSignable through; every source failed → null", async () => {
    const spy = vi.spyOn(app.kavach.federation, "countSignable");
    spy.mockResolvedValueOnce({ count: 3, expiringWithinHour: 1, partial: true, capped: false, unavailableApps: ["dopams"] });
    let r = await as(app, sp, "GET", `/api/v1/dashboards/DISTRICT?nodePath=${GNT}&from=${addDays(istDate(new Date()), -3)}`);
    expect(tileOf(r.json(), "PENDING_SIGNOFFS")?.value).toEqual({ count: 3, expiringWithinHour: 1, partial: true, capped: false, unavailableApps: ["dopams"] });
    spy.mockResolvedValueOnce({ count: 0, expiringWithinHour: 0, partial: true, capped: false, unavailableApps: ["kavach", "dopams", "forensic", "social-media"] });
    r = await as(app, sp, "GET", `/api/v1/dashboards/DISTRICT?nodePath=${GNT}&from=${addDays(istDate(new Date()), -4)}`);
    expect(tileOf(r.json(), "PENDING_SIGNOFFS")?.value).toBeNull();
    spy.mockRestore();
  });

  it("TC-026 RECO_STATUS counts the current shift; ISSUED_PLAN shows the MODIFIED allocation to its station only", async () => {
    const { shiftDate, shift } = currentShift(new Date());
    const expiresAt = new Date(Date.now() + 2 * HOUR);
    const mv = await newModelVersion(db, "hotspot_dbscan", "CANDIDATE");
    const plan = async () => {
      const outputId = await raiseIn(db, "kavach", "PATROL_RECOMMENDATION", GNT, "u_analyst", {
        expiresAt,
        payload: { areas: [{ rankNo: 1, psCd: PS1_CD, beatOfficers: 2, vehicles: 1 }], stations: { [PS1_CD]: { availableOfficers: 10, availableVehicles: 5 } } },
      });
      const rec = await db.query(
        "INSERT INTO kavach.recommendation (district_path, shift_date, shift, model_version_id, output_id, expires_at) VALUES ($1::ltree, $2, $3, $4, $5, $6) RETURNING recommendation_id",
        [GNT, shiftDate, shift, mv, outputId, expiresAt],
      );
      await db.query(
        `INSERT INTO kavach.recommendation_area (recommendation_id, rank_no, ps_cd, cell_geom, predicted_risk, beat_officers, vehicles, reasons)
         VALUES ($1, 1, $2, ST_MakeEnvelope(80.3, 16.18, 80.31, 16.19, 4326), 0.8, 2, 1, '{}'::jsonb)`,
        [rec.rows[0].recommendation_id, PS1_CD],
      );
      return { outputId, recommendationId: rec.rows[0].recommendation_id as string };
    };
    await plan(); // stays pending
    const issued = await plan();
    const c = await db.connect();
    let signoffId: string;
    try {
      const principal = { username: "sp_gnt", source: "session" as const, scopePaths: [GNT], postings: [{ path: GNT, rank: "SP", rank_level: 4 as const, designation: "SP Guntur" }], roles: ["sp"] };
      const res = await signOffAndApply(c, KAVACH_REGISTRY, { outputId: issued.outputId, principal, decision: "MODIFY", basis: BASIS, requestId: "p16-modify", modifiedPayload: { areas: [{ rankNo: 1, beatOfficers: 4, vehicles: 2 }] } }, { modifyValidators: { ...KAVACH_MODIFY_VALIDATORS } });
      signoffId = (res as unknown as { signoff: { signoffId: string } }).signoff.signoffId;
    } finally {
      c.release();
    }
    await db.query("INSERT INTO kavach.recommendation_issue (recommendation_id, output_id, signoff_id, issued_by) VALUES ($1, $2, $3, 'sp_gnt')", [issued.recommendationId, issued.outputId, signoffId]);
    const r = await as(app, sp, "GET", `/api/v1/dashboards/DISTRICT?nodePath=${GNT}&from=${addDays(istDate(new Date()), -5)}`);
    expect(tileOf(r.json(), "RECO_STATUS")?.value).toMatchObject({ shiftDate, shift, PENDING_SIGNOFF: 1, ISSUED: 1 });
    const sho = await officer(app, "sho", PS1);
    const st = (await as(app, sho, "GET", `/api/v1/dashboards/POLICE_STATION?nodePath=${PS1}`)).json();
    expect(st.tiles[0].kpi).toBe("ISSUED_PLAN");
    const plans = (st.tiles[0].value as { plans: Array<{ areas: Array<{ beatOfficers: number; vehicles: number; psCd: string }>; issuedBy: string }> }).plans;
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ issuedBy: "sp_gnt", areas: [{ psCd: PS1_CD, beatOfficers: 4, vehicles: 2 }] });
    const sho9 = await officer(app, "sho", PS9);
    const st9 = (await as(app, sho9, "GET", `/api/v1/dashboards/POLICE_STATION?nodePath=${PS9}`)).json();
    expect((st9.tiles[0].value as { plans: unknown[] }).plans).toEqual([]);
  });

  it("TC-027 current shift at 02:30 IST is NIGHT of the previous date (AMB-29)", () => {
    expect(currentShift(new Date("2026-12-03T02:30:00+05:30"))).toEqual({ shiftDate: "2026-12-02", shift: "NIGHT" });
    expect(currentShift(new Date("2026-12-03T06:00:00+05:30"))).toEqual({ shiftDate: "2026-12-03", shift: "MORNING" });
    expect(currentShift(new Date("2026-12-03T21:59:00+05:30"))).toEqual({ shiftDate: "2026-12-03", shift: "EVENING" });
    expect(currentShift(new Date("2026-12-03T22:00:00+05:30"))).toEqual({ shiftDate: "2026-12-03", shift: "NIGHT" });
  });
});

describe("tile cache (TC-028, D-14)", () => {
  it("a second call within 30 s is served from cache; after 31 s the new value shows", async () => {
    let t = Date.now();
    const cache = createTileCache(() => t);
    cache.set("k", new Map([["FIR_COUNT", { value: 1, baseline: 0 }]]));
    t += 29_000;
    expect(cache.get("k")?.get("FIR_COUNT")?.value).toBe(1);
    t += 2_000;
    expect(cache.get("k")).toBeNull();
    // through the route with an injected clock
    let now = Date.now();
    const clocked = await buildFr011App({}, { now: () => new Date(now) });
    try {
      const who = await officer(clocked, "sho", PS1);
      const url = `/api/v1/dashboards/POLICE_STATION?nodePath=${PS1}`;
      const v1 = tileOf((await as(clocked, who, "GET", url)).json(), "FIR_COUNT")?.value as number;
      await insertFirEvent(db, { registeredAt: new Date(now - HOUR) });
      await refreshKpi(db);
      expect(tileOf((await as(clocked, who, "GET", url)).json(), "FIR_COUNT")?.value).toBe(v1);
      now += 31_000;
      expect(tileOf((await as(clocked, who, "GET", url)).json(), "FIR_COUNT")?.value).toBe(v1 + 1);
    } finally {
      await clocked.close();
    }
  });
});
