// AM-P16-BOUNDARY (P19): OSM (ODbL-1.0) state/district boundaries -> analytics.area_boundary.
// Unit: parseBoundaryFile on the committed derived file and on broken variants. Integration (real throwaway kavach DB,
// TH-DB-READY): load the committed file as the migrator inside a transaction that is ROLLED BACK, so the FR-011 suites'
// synthetic fixture boxes are untouched.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadHierarchyRef } from "../geo/area";
import { loadAreaBoundaries, OSM_ATTRIBUTION, OSM_LICENCE, parseBoundaryFile } from "../geo/area-boundary-load";
import { REPO } from "./db-env";
import { testDb } from "./helpers";

const FILE = resolve(REPO, "deploy/kavach-demo/boundaries/ap-districts.osm.geojson");
const TEXT = readFileSync(FILE, "utf8");
const HIER = JSON.parse(readFileSync(resolve(REPO, "apps/cctns-simulator/data/ap-hierarchy.json"), "utf8"));
const mutate = (fn: (d: any) => void): string => {
  const d = JSON.parse(TEXT);
  fn(d);
  return JSON.stringify(d);
};

describe("OSM boundary file (unit)", () => {
  it("is ODbL-1.0 with attribution, a pinned snapshot, the state + every hierarchy district exactly once", () => {
    const meta = JSON.parse(TEXT).metadata;
    expect(meta.licence).toBe(OSM_LICENCE);
    expect(meta.attribution).toBe(OSM_ATTRIBUTION);
    expect(meta.source).toMatch(/OpenStreetMap via Overpass API/);
    const { snapshot, rows } = parseBoundaryFile(TEXT);
    expect(snapshot).toBe("2026-02-01T00:00:00Z");
    const districts = HIER.nodes.filter((n: any) => n.level === "DISTRICT").map((n: any) => n.path).sort();
    expect(rows.filter((r) => r.level === "DISTRICT").map((r) => r.nodePath).sort()).toEqual(districts);
    expect(rows.filter((r) => r.level === "STATE").map((r) => r.nodePath)).toEqual(["ap"]);
    for (const r of rows) {
      expect(r.source).toBe(`OpenStreetMap via Overpass API, snapshot 2026-02-01T00:00:00Z, relation ${r.osmRelationId}`);
      expect(r.nameTe).toMatch(/[ఀ-౿]/);
    }
  });
  it("stays small enough to commit (< 2 MB)", () => {
    expect(Buffer.byteLength(TEXT)).toBeLessThan(2 * 1024 * 1024);
  });
  it.each([
    ["wrong licence", (d: any) => { d.metadata.licence = "CC-BY-4.0"; }, /licence must be ODbL-1.0/],
    ["missing attribution", (d: any) => { delete d.metadata.attribution; }, /attribution/],
    ["no snapshot", (d: any) => { delete d.metadata.snapshot; }, /snapshot/],
    ["bad node path", (d: any) => { d.features[0].properties.node_path = "AP DROP"; }, /invalid node_path/],
    ["bad level", (d: any) => { d.features[1].properties.level = "MANDAL"; }, /invalid level/],
    ["no Telugu name", (d: any) => { d.features[2].properties.name_te = ""; }, /name_en and name_te/],
    ["point geometry", (d: any) => { d.features[3].geometry = { type: "Point", coordinates: [80, 16] }; }, /Polygon or MultiPolygon/],
    ["duplicate node path", (d: any) => { d.features.push(d.features[4]); }, /duplicate node_path/],
  ])("rejects %s", (_n, fn, re) => {
    expect(() => parseBoundaryFile(mutate(fn))).toThrow(re);
  });
});

describe("OSM boundary load (integration, rolled back)", () => {
  let db: pg.Pool;
  beforeAll(async () => {
    db = new pg.Pool({ connectionString: testDb().migratorUrl, max: 2 });
    await loadHierarchyRef(db, JSON.stringify(HIER)); // idempotent upsert, same as the FR-011 fixtures
  });
  afterAll(async () => {
    await db?.end();
  });

  it("loads 27 valid ODbL rows (state + 26 districts) with source, licence and is_synthetic false", async () => {
    const { rows } = parseBoundaryFile(TEXT);
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      expect(await loadAreaBoundaries(c, rows)).toEqual({ upserted: 27 });
      const r = await c.query(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE licence = 'ODbL-1.0' AND NOT is_synthetic AND source LIKE 'OpenStreetMap via Overpass API, snapshot 2026-02-01%')::int AS osm,
                bool_and(ST_IsValid(geom)) AS valid, bool_and(ST_SRID(geom) = 4326 AND GeometryType(geom) = 'MULTIPOLYGON') AS typed
           FROM analytics.area_boundary WHERE node_path::text = ANY ($1::text[])`,
        [rows.map((x) => x.nodePath)],
      );
      expect(r.rows[0]).toEqual({ n: 27, osm: 27, valid: true, typed: true });
      // the 26 district polygons tile the state (simplified as one coverage): areas agree within 0.1 %
      const a = await c.query(
        `SELECT (SELECT ST_Area(geom::geography) FROM analytics.area_boundary WHERE node_path = 'ap') AS state,
                (SELECT sum(ST_Area(b.geom::geography)) FROM analytics.area_boundary b
                   WHERE b.level = 'DISTRICT' AND b.node_path::text = ANY ($1::text[])) AS districts`,
        [rows.filter((x) => x.level === "DISTRICT").map((x) => x.nodePath)],
      );
      expect(Math.abs(a.rows[0].state - a.rows[0].districts) / a.rows[0].state).toBeLessThan(0.001);
      // a known point (Vijayawada, 16.5062 N 80.648 E) lies in the NTR district polygon
      const p = await c.query(
        "SELECT node_path::text AS p FROM analytics.area_boundary WHERE level = 'DISTRICT' AND node_path::text = ANY ($1::text[]) AND ST_Contains(geom, ST_SetSRID(ST_MakePoint(80.648, 16.5062), 4326))",
        [rows.map((x) => x.nodePath)],
      );
      expect(p.rows.map((x: { p: string }) => x.p)).toEqual(["ap.cpt_vjwd.dst_2813"]);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });

  it("fails closed when a node path is not in the hierarchy reference", async () => {
    const { rows } = parseBoundaryFile(TEXT);
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      await expect(loadAreaBoundaries(c, [{ ...rows[0], nodePath: "ap.no_such_district" }])).rejects.toThrow(/not in kavach.hierarchy_node_ref/);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });
});
