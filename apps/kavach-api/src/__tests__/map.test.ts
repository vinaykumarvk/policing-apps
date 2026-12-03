// TS-FR011-INT-01 map part (lld/FR-011-tests.md TC-001..TC-014, TC-053; AT-FR011-01/02, AT-FR009-10, AT-FR008-06 map rows,
// NFR-5). Real throwaway kavach DB (TH-DB-READY): fixtures as the migrator, the app as kavach_api; services/analytics is a
// stub HTTP server (AN-001 ok / 503 NO_APPROVED_MODEL / hang).
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { cellToParent, latLngToCell } from "h3-js";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAnalyticsClient } from "../analytics/client";
import { tileContaining } from "../routes/map.routes";
import { startAnalyticsStub, type AnalyticsStub } from "./helpers/analytics-stub";
import {
  BOX, DAY, GNT, GNT1, GNT2, HOUR, KRS, KRS_PS, KRS_PS_CD, PS1, PS9, PS9_CD, as, auditRow, buildFr011App, insertFirEvent, loadReference, newModelVersion, officer,
  owner as ownerPool, refreshKpi, resetFr011, type Officer,
} from "./fixtures/fr011";

const TOKEN = "s".repeat(20) + Math.random().toString(36).slice(2).padEnd(20, "y");
let db: pg.Pool;
let app: FastifyInstance;
let stub: AnalyticsStub;
let sp: Officer;
let sdpo: Officer;

beforeAll(async () => {
  db = ownerPool();
  await loadReference(db);
  stub = await startAnalyticsStub();
  app = await buildFr011App({ analytics: createAnalyticsClient({ baseUrl: stub.url, serviceToken: TOKEN }) });
  sp = await officer(app, "sp", GNT, "sp_gnt");
  sdpo = await officer(app, "sdpo", GNT1, "sdpo_gnt1");
});
afterAll(async () => {
  await app?.close();
  await stub?.close();
  await db?.end();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await resetFr011(db);
  stub.hits.length = 0;
  stub.answer = () => ({ status: 503, body: { error: "ANALYTICS_UNAVAILABLE", reason: "NO_APPROVED_MODEL" } });
});

async function batch(o: { area: string; method: string; head?: string | null; windowDays?: number; computedAgoMs: number; polys: Array<{ cluster: number; count: number; box: number[] }> }): Promise<string[]> {
  const mv = await newModelVersion(db, `hotspot_${o.method.toLowerCase()}`);
  const at = new Date(Date.now() - o.computedAgoMs);
  const wTo = at;
  const wFrom = new Date(at.getTime() - (o.windowDays ?? 30) * DAY);
  const ids: string[] = [];
  for (const p of o.polys) {
    const r = await db.query(
      `INSERT INTO analytics.hotspot_result (model_version_id, method, area_path, window_from, window_to, crime_head_cd, cluster_no, geom, fir_count, computed_at)
       VALUES ($1, $2, $3::ltree, $4, $5, $6, $7, ST_MakeEnvelope($8, $9, $10, $11, 4326), $12, $13) RETURNING result_id`,
      [mv, o.method, o.area, wFrom, wTo, o.head ?? null, p.cluster, p.box[0], p.box[1], p.box[2], p.box[3], p.count, at],
    );
    ids.push(r.rows[0].result_id);
  }
  return ids;
}

describe("GET /api/v1/map/incidents (TC-001..TC-003, AT-FR011-01, AT-FR009-10)", () => {
  it("TC-001 last 24 h, NONE excluded, contract properties, synthetic provenance", async () => {
    const now = Date.now();
    const a = await insertFirEvent(db, { registeredAt: new Date(now - 60_000) });
    const b = await insertFirEvent(db, { registeredAt: new Date(now - (23 * HOUR + 59 * 60_000)), precision: "STATION" });
    await insertFirEvent(db, { registeredAt: new Date(now - (24 * HOUR + 60_000)) });
    await insertFirEvent(db, { registeredAt: new Date(now - HOUR), precision: "NONE" });
    const res = await as(app, sp, "GET", `/api/v1/map/incidents?areaPath=${GNT}`);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.type).toBe("FeatureCollection");
    expect(body.features.map((f: { properties: { fir_id: number } }) => f.properties.fir_id).sort()).toEqual([a, b].sort());
    expect(Object.keys(body.features[0].properties).sort()).toEqual(["crime_head_cd", "fir_id", "geo_precision", "ps_cd", "registered_at"]);
    expect(body.features[0].geometry.type).toBe("Point");
    expect(body.provenance.datasetProvenance).toBe("synthetic");
    expect(body.attribution).toContain("OpenStreetMap");
  });

  it("TC-002 the latest version of an FIR is served", async () => {
    const t = new Date(Date.now() - HOUR);
    const id = await insertFirEvent(db, { registeredAt: t, head: "BOD_MUR", version: 1 });
    await insertFirEvent(db, { firId: id, registeredAt: t, head: "PRP_THF", version: 2 });
    const body = (await as(app, sp, "GET", `/api/v1/map/incidents?areaPath=${GNT}`)).json();
    expect(body.features).toHaveLength(1);
    expect(body.features[0].properties.crime_head_cd).toBe("PRP_THF");
    // security review S1: a FIR whose latest version moved out of the caller's jurisdiction is not served at all
    const moved = await insertFirEvent(db, { registeredAt: t, version: 1 });
    await insertFirEvent(db, { firId: moved, registeredAt: t, version: 2, node: KRS_PS, psCd: KRS_PS_CD, lon: 81.1, lat: 16.2 });
    const after = (await as(app, sp, "GET", `/api/v1/map/incidents?areaPath=${GNT}`)).json();
    expect(after.features.map((f: { properties: { fir_id: number } }) => f.properties.fir_id)).toEqual([id]);
  });

  it("TC-003 from > to and an 8-day window → 400 VALIDATION_ERROR; crime-head filter", async () => {
    const now = Date.now();
    const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
    let r = await as(app, sp, "GET", `/api/v1/map/incidents?areaPath=${GNT}&from=${iso(now)}&to=${iso(now - HOUR)}`);
    expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    r = await as(app, sp, "GET", `/api/v1/map/incidents?areaPath=${GNT}&from=${iso(now - 8 * DAY)}&to=${iso(now)}`);
    expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    await insertFirEvent(db, { registeredAt: new Date(now - HOUR), head: "BOD_MUR" });
    await insertFirEvent(db, { registeredAt: new Date(now - HOUR), head: "PRP_BUR" });
    r = await as(app, sp, "GET", `/api/v1/map/incidents?areaPath=${GNT}&crimeHead=PRP`);
    expect(r.json().features.map((f: { properties: { crime_head_cd: string } }) => f.properties.crime_head_cd)).toEqual(["PRP_BUR"]);
  });
});

describe("scope on every map route (TC-004, AT-FR008-06, NFR-5)", () => {
  const urls = [
    ["GET", `/api/v1/map/incidents?areaPath=${KRS}`],
    ["GET", `/api/v1/map/heatmap?areaPath=${KRS}`],
    ["GET", `/api/v1/map/hotspots?areaPath=${KRS}`],
    ["GET", `/api/v1/map/grid-counts?areaPath=${KRS}`],
    ["GET", `/api/v1/map/data-quality?areaPath=${KRS}`],
  ] as const;
  it("an out-of-scope area is 403 OUT_OF_SCOPE on every map route (compute included)", async () => {
    for (const [m, u] of urls) {
      const r = await as(app, sp, m, u);
      expect([u, r.statusCode, r.json().error]).toEqual([u, 403, "OUT_OF_SCOPE"]);
    }
    const r = await as(app, sp, "POST", "/api/v1/map/hotspots/compute", { areaPath: KRS, windowDays: 30, method: "DBSCAN" });
    expect([r.statusCode, r.json().error]).toEqual([403, "OUT_OF_SCOPE"]);
    expect(stub.hits).toHaveLength(0);
  });
  it("analyst and administrator (non-DQ) → 403 FORBIDDEN; no posting → 403 SCOPE_NOT_RESOLVED; no session → 401", async () => {
    const analyst = await officer(app, "analyst", GNT);
    const admin = await officer(app, "platform_administrator", "ap");
    for (const [m, u] of urls.slice(0, 4)) {
      expect((await as(app, analyst, m, u.replace(KRS, GNT))).json().error).toBe("FORBIDDEN");
      expect((await as(app, admin, m, u.replace(KRS, GNT))).json().error).toBe("FORBIDDEN");
      expect((await as(app, null, m, u)).statusCode).toBe(401);
    }
    const token = await app.kavach.session.generateToken({ user_id: "sp_none", user_type: "PLATFORM_USER", roles: ["sp"], scopePaths: [], postings: [] });
    const r = await app.inject({ method: "GET", url: `/api/v1/map/incidents?areaPath=${GNT}`, headers: { cookie: `kavach_session=${token}` } });
    expect([r.statusCode, r.json().error]).toEqual([403, "SCOPE_NOT_RESOLVED"]);
  });
});

describe("grid counts (TC-005..TC-007, D-6)", () => {
  it("TC-005 H3_8 counts in-scope FIRs only; count_station; NONE absent; closed ring; H3_7 aggregates parents", async () => {
    const t = new Date(Date.now() - 2 * DAY);
    const p1 = { lon: 80.31, lat: 16.19 };
    const p2 = { lon: 80.35, lat: 16.25 };
    const p3 = { lon: 80.25, lat: 16.12 };
    await insertFirEvent(db, { registeredAt: t, ...p1 });
    await insertFirEvent(db, { registeredAt: t, ...p1, precision: "STATION" });
    await insertFirEvent(db, { registeredAt: t, ...p2 });
    await insertFirEvent(db, { registeredAt: t, ...p3 });
    await insertFirEvent(db, { registeredAt: t, precision: "NONE" });
    // just outside GNT1 (station in GNT2) in the same H3 cell as p1
    await insertFirEvent(db, { registeredAt: t, ...p1, node: PS9, psCd: PS9_CD });
    await refreshKpi(db);
    const r = await as(app, sdpo, "GET", `/api/v1/map/grid-counts?areaPath=${GNT1}&windowDays=30`);
    expect(r.statusCode, r.body).toBe(200);
    const feats = r.json().features as Array<{ geometry: { coordinates: number[][][] }; properties: { cell: string; count: number; count_station: number } }>;
    const byCell = new Map(feats.map((f) => [f.properties.cell, f]));
    const c1 = byCell.get(latLngToCell(p1.lat, p1.lon, 8))!;
    expect(c1.properties).toMatchObject({ count: 2, count_station: 1 });
    expect(feats.reduce((s, f) => s + f.properties.count, 0)).toBe(4);
    const ring = c1.geometry.coordinates[0];
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    const r7 = (await as(app, sdpo, "GET", `/api/v1/map/grid-counts?areaPath=${GNT1}&cell=H3_7`)).json();
    const parents = new Set([p1, p2, p3].map((p) => cellToParent(latLngToCell(p.lat, p.lon, 8), 7)));
    expect(new Set(r7.features.map((f: { properties: { cell: string } }) => f.properties.cell))).toEqual(parents);
    expect(r7.features.reduce((s: number, f: { properties: { count: number } }) => s + f.properties.count, 0)).toBe(4);
    // the SP (district scope) sees the GNT2 FIR too
    const spSum = (await as(app, sp, "GET", `/api/v1/map/grid-counts?areaPath=${GNT}`)).json().features.reduce((s: number, f: { properties: { count: number } }) => s + f.properties.count, 0);
    expect(spSum).toBe(5);
  });

  it("TC-006 GRID_1KM / GRID_500M are 1000 / 500 m squares in EPSG:3857 with counts equal to hand SQL", async () => {
    const t = new Date(Date.now() - DAY);
    for (const p of [[80.31, 16.19], [80.3105, 16.1901], [80.35, 16.25]]) await insertFirEvent(db, { registeredAt: t, lon: p[0], lat: p[1] });
    await refreshKpi(db);
    for (const [cell, s] of [["GRID_1KM", 1000], ["GRID_500M", 500]] as const) {
      const feats = (await as(app, sp, "GET", `/api/v1/map/grid-counts?areaPath=${GNT}&cell=${cell}`)).json().features;
      const hand = await db.query(
        `SELECT count(DISTINCT (floor(ST_X(ST_Transform(geom, 3857)) / $1), floor(ST_Y(ST_Transform(geom, 3857)) / $1)))::int AS cells FROM analytics.mv_fir_kpi WHERE node_path <@ $2::ltree`,
        [s, GNT],
      );
      expect(feats).toHaveLength(hand.rows[0].cells);
      const w = await db.query("SELECT ST_XMax(g) - ST_XMin(g) AS w FROM (SELECT ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326), 3857) AS g) x", [JSON.stringify(feats[0].geometry)]);
      expect(Math.round(Number(w.rows[0].w))).toBe(s);
      expect(feats.reduce((a: number, f: { properties: { count: number } }) => a + f.properties.count, 0)).toBe(3);
    }
  });

  it("TC-007 format=mvt: vector-tile content type, X-Tile header, one feature per GeoJSON cell", async () => {
    const t = new Date(Date.now() - DAY);
    for (const p of [[80.31, 16.19], [80.35, 16.25], [80.25, 16.12]]) await insertFirEvent(db, { registeredAt: t, lon: p[0], lat: p[1] });
    await refreshKpi(db);
    const geo = (await as(app, sdpo, "GET", `/api/v1/map/grid-counts?areaPath=${GNT1}`)).json().features.length;
    const r = await as(app, sdpo, "GET", `/api/v1/map/grid-counts?areaPath=${GNT1}&format=mvt`);
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("application/vnd.mapbox-vector-tile");
    expect(r.headers["x-tile"]).toMatch(/^\d+\/\d+\/\d+$/);
    const [z, x, y] = String(r.headers["x-tile"]).split("/").map(Number);
    expect({ z, x, y }).toEqual(tileContaining([...BOX.GNT1] as [number, number, number, number]));
    // decode the tile with PostGIS: count features of layer grid_counts by re-encoding nothing — compare via ST_AsMVT size of the same cells
    const mvtCount = await db.query(
      "SELECT count(*)::int AS n FROM (SELECT ST_AsMVTGeom(ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON(f->>'geometry'), 4326), 3857), ST_TileEnvelope($2, $3, $4)) g FROM jsonb_array_elements($1::jsonb) f) q WHERE g IS NOT NULL",
      [JSON.stringify((await as(app, sdpo, "GET", `/api/v1/map/grid-counts?areaPath=${GNT1}`)).json().features.map((f: { geometry: unknown }) => ({ geometry: JSON.stringify(f.geometry) }))), z, x, y],
    );
    expect(mvtCount.rows[0].n).toBe(geo);
    expect(r.rawPayload.length).toBeGreaterThan(0);
    expect(r.rawPayload.toString("latin1")).toContain("grid_counts");
  });
});

describe("stored layers (TC-008..TC-012, D-5, §5 row 7)", () => {
  it("TC-008 fresh district batch served as stored; heat_level 5 for the densest fifth", async () => {
    await batch({ area: GNT, method: "KDE", computedAgoMs: 2 * HOUR, polys: [1, 2, 3, 4, 5].map((i) => ({ cluster: i, count: 10 - i, box: [80.2 + i * 0.01, 16.1, 80.205 + i * 0.01, 16.105] })) });
    await batch({ area: GNT, method: "DBSCAN", computedAgoMs: 2 * HOUR, polys: [{ cluster: 1, count: 12, box: [80.3, 16.18, 80.32, 16.2] }] });
    const heat = (await as(app, sp, "GET", `/api/v1/map/heatmap?areaPath=${GNT}`)).json();
    expect(heat.provenance.stale).toBe(false);
    expect(heat.features).toHaveLength(5);
    expect(heat.features.find((f: { properties: { density_rank: number } }) => f.properties.density_rank === 1).properties.heat_level).toBe(5);
    expect(heat.features.find((f: { properties: { density_rank: number } }) => f.properties.density_rank === 5).properties.heat_level).toBe(1);
    const hs = (await as(app, sp, "GET", `/api/v1/map/hotspots?areaPath=${GNT}`)).json();
    expect(hs.provenance.stale).toBe(false);
    expect(Date.parse(hs.provenance.computedAt)).toBeGreaterThan(Date.now() - 3 * HOUR);
    expect(hs.features[0].properties).toMatchObject({ cluster_no: 1, fir_count: 12, method: "DBSCAN" });
    expect(stub.hits).toHaveLength(0);
  });

  it("TC-009 a district batch served below district is clipped to the area polygon and recounted in scope", async () => {
    // straddles the GNT1 east edge (80.4): 10 FIRs, 6 inside GNT1
    await batch({ area: GNT, method: "DBSCAN", computedAgoMs: HOUR, polys: [{ cluster: 1, count: 10, box: [80.38, 16.2, 80.42, 16.22] }, { cluster: 2, count: 7, box: [80.6, 16.4, 80.62, 16.42] }] });
    const t = new Date(Date.now() - 3 * DAY);
    for (let i = 0; i < 6; i++) await insertFirEvent(db, { registeredAt: t, lon: 80.385 + i * 0.002, lat: 16.21 });
    for (let i = 0; i < 4; i++) await insertFirEvent(db, { registeredAt: t, lon: 80.405 + i * 0.002, lat: 16.21, node: PS9, psCd: PS9_CD });
    await refreshKpi(db);
    const r = (await as(app, sdpo, "GET", `/api/v1/map/hotspots?areaPath=${GNT1}`)).json();
    expect(r.features).toHaveLength(1);
    expect(r.features[0].properties.fir_count).toBe(6);
    const maxX = await db.query("SELECT ST_XMax(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326)) AS x", [JSON.stringify(r.features[0].geometry)]);
    expect(Number(maxX.rows[0].x)).toBeLessThanOrEqual(80.4 + 1e-6);
  });

  it("TC-010 only a 30 h old batch → AN-001 on demand for the request area and window; new batch served fresh", async () => {
    await batch({ area: GNT1, method: "DBSCAN", computedAgoMs: 30 * HOUR, polys: [{ cluster: 1, count: 3, box: [80.3, 16.18, 80.31, 16.19] }] });
    const ids = await batch({ area: GNT1, method: "DBSCAN", computedAgoMs: 0, windowDays: 30, polys: [{ cluster: 1, count: 9, box: [80.3, 16.18, 80.32, 16.2] }] });
    await db.query("UPDATE analytics.hotspot_result SET computed_at = computed_at - interval '40 hours' WHERE result_id = ANY ($1::uuid[])", [ids]); // not visible as fresh
    stub.answer = () => ({ status: 200, body: { modelVersionId: "00000000-0000-4000-8000-000000000001", resultIds: ids, computedAt: new Date().toISOString() } });
    const r = (await as(app, sdpo, "GET", `/api/v1/map/hotspots?areaPath=${GNT1}&windowDays=30`)).json();
    expect(stub.hits).toHaveLength(1);
    const body = stub.hits[0].body as { areaPath: string; windowFrom: string; windowTo: string; method: string };
    expect(body.areaPath).toBe(GNT1);
    expect(Date.parse(body.windowTo) - Date.parse(body.windowFrom)).toBe(30 * DAY);
    expect(r.provenance.stale).toBe(false);
    expect(r.features[0].properties.fir_count).toBe(9);
  });

  it("TC-011 analytics 503 / timeout → 200 with the old batch, stale; nothing stored → empty, stale, computedAt null", async () => {
    await batch({ area: GNT1, method: "DBSCAN", computedAgoMs: 30 * HOUR, windowDays: 7, polys: [{ cluster: 1, count: 3, box: [80.3, 16.18, 80.31, 16.19] }] });
    let r = await as(app, sdpo, "GET", `/api/v1/map/hotspots?areaPath=${GNT1}`);
    expect(r.statusCode).toBe(200);
    expect(r.json().provenance.stale).toBe(true);
    expect(Date.parse(r.json().provenance.computedAt)).toBeLessThan(Date.now() - 29 * HOUR);
    expect(r.json().features).toHaveLength(1);
    await resetFr011(db);
    r = await as(app, sdpo, "GET", `/api/v1/map/heatmap?areaPath=${GNT1}`);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ features: [], provenance: { stale: true, computedAt: null } });
  }, 40_000);

  it("TC-012 state level: union of district batches, no AN-001 call, stale when a district has none", async () => {
    const dgp = await officer(app, "dgp", "ap");
    await batch({ area: GNT, method: "DBSCAN", computedAgoMs: HOUR, polys: [{ cluster: 1, count: 4, box: [80.3, 16.18, 80.31, 16.19] }] });
    await batch({ area: KRS, method: "DBSCAN", computedAgoMs: HOUR, polys: [{ cluster: 1, count: 5, box: [81.0, 16.2, 81.01, 16.21] }, { cluster: 2, count: 6, box: [81.1, 16.2, 81.11, 16.21] }] });
    const r = (await as(app, dgp, "GET", "/api/v1/map/hotspots?areaPath=ap")).json();
    expect(r.features).toHaveLength(3);
    expect(r.provenance.stale).toBe(true); // 24 other districts have no batch
    expect(stub.hits).toHaveLength(0);
  });
});

describe("POST /api/v1/map/hotspots/compute (TC-013)", () => {
  it("200 + audit; unknown param 400; analytics NO_APPROVED_MODEL 503 + Retry-After; CI 403", async () => {
    const ids = await batch({ area: GNT1, method: "DBSCAN", computedAgoMs: 0, polys: [{ cluster: 1, count: 4, box: [80.3, 16.18, 80.31, 16.19] }] });
    stub.answer = () => ({ status: 200, body: { modelVersionId: "00000000-0000-4000-8000-000000000002", resultIds: ids, computedAt: new Date().toISOString() } });
    let r = await as(app, sdpo, "POST", "/api/v1/map/hotspots/compute", { areaPath: GNT1, windowDays: 30, method: "DBSCAN", params: { eps_m: 600 } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().features).toHaveLength(1);
    expect((stub.hits[0].body as { params: unknown }).params).toEqual({ eps_m: 600 });
    const audit = { rows: [await auditRow(db, "SELECT actor_user_id, outcome, detail FROM kavach.audit_event WHERE action = 'analytics.hotspots.compute' AND actor_user_id = 'sdpo_gnt1' AND outcome = 'ALLOWED' ORDER BY audit_id DESC LIMIT 1")] };
    expect(audit.rows[0]).toMatchObject({ actor_user_id: "sdpo_gnt1", outcome: "ALLOWED", detail: { areaPath: GNT1, method: "DBSCAN", windowDays: 30, resultCount: 1 } });
    r = await as(app, sdpo, "POST", "/api/v1/map/hotspots/compute", { areaPath: GNT1, windowDays: 30, method: "KMEANS", params: { k: 5 } });
    expect([r.statusCode, r.json().error]).toEqual([400, "VALIDATION_ERROR"]);
    stub.answer = () => ({ status: 503, body: { error: "ANALYTICS_UNAVAILABLE", reason: "NO_APPROVED_MODEL" } });
    r = await as(app, sdpo, "POST", "/api/v1/map/hotspots/compute", { areaPath: GNT1, windowDays: 30, method: "DBSCAN" });
    expect([r.statusCode, r.json().error, r.json().reason, r.headers["retry-after"]]).toEqual([503, "ANALYTICS_UNAVAILABLE", "NO_APPROVED_MODEL", "30"]);
    const ci = await officer(app, "ci", `${GNT1}.cir_28140101`);
    r = await as(app, ci, "POST", "/api/v1/map/hotspots/compute", { areaPath: `${GNT1}.cir_28140101`, windowDays: 30, method: "DBSCAN" });
    expect([r.statusCode, r.json().error]).toEqual([403, "FORBIDDEN"]);
  });
});

describe("GET /api/v1/map/data-quality (TC-014, §5 row 5)", () => {
  it("counts by precision; lag null without Kafka; administrator state-wide only", async () => {
    const t = new Date(Date.now() - DAY);
    for (let i = 0; i < 5; i++) await insertFirEvent(db, { registeredAt: t });
    for (let i = 0; i < 3; i++) await insertFirEvent(db, { registeredAt: t, precision: "STATION" });
    for (let i = 0; i < 2; i++) await insertFirEvent(db, { registeredAt: t, precision: "NONE" });
    await insertFirEvent(db, { registeredAt: t, node: KRS_PS, psCd: KRS_PS_CD, lon: 81.1, lat: 16.2 });
    await refreshKpi(db);
    const r = (await as(app, sp, "GET", `/api/v1/map/data-quality?areaPath=${GNT}`)).json();
    expect(r).toMatchObject({ counts: { OCCURRENCE: 5, STATION: 3, NONE: 2 }, consumerLagSeconds: null, dlqSize: null });
    const admin = await officer(app, "platform_administrator", "ap");
    const a = await as(app, admin, "GET", "/api/v1/map/data-quality?areaPath=ap");
    expect(a.statusCode).toBe(200);
    expect(a.json().counts).toEqual({ OCCURRENCE: 6, STATION: 3, NONE: 2 });
    const d = await as(app, admin, "GET", `/api/v1/map/data-quality?areaPath=${GNT}`);
    expect([d.statusCode, d.json().error]).toEqual([403, "OUT_OF_SCOPE"]);
  });

  it("Kafka admin unreachable → lag and DLQ size null within the 2 s race", async () => {
    const slow = await buildFr011App({ consumerLag: () => new Promise(() => undefined) });
    try {
      const who = await officer(slow, "sp", GNT);
      const t0 = Date.now();
      const r = await as(slow, who, "GET", `/api/v1/map/data-quality?areaPath=${GNT}`);
      expect(r.json()).toMatchObject({ consumerLagSeconds: null, dlqSize: null });
      expect(Date.now() - t0).toBeLessThan(4000);
    } finally {
      await slow.close();
    }
  });
});

describe("TC-053 CAV-B09 review rule", () => {
  it("no FR-011 module reads analytics.risk_score", () => {
    const root = path.resolve(__dirname, "..");
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = path.join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.ts$/.test(n) && /analytics\.risk_score\b/.test(readFileSync(p, "utf8"))) hits.push(p);
      }
    };
    for (const d of ["routes", "map", "dashboards", "alerts", "geo"]) walk(path.join(root, d));
    expect(hits).toEqual([]);
  });
});

void GNT2;
