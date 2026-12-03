// Stored analytics layers — heat (KDE) and hotspots (DBSCAN/KMEANS) (LLD FR-011 §5.3, D-5; §5 row 7; NFR-5).
// Order: exact-area fresh batch → containing-district fresh batch (clipped + recounted in scope) → on-demand AN-001 for
// district-or-below areas → last stored batch with stale = true. State/range areas union the districts' latest batches
// (no on-demand call). A district batch served for a smaller area never carries out-of-scope FIRs: its geometry is
// clipped to the area polygon and fir_count recounted over in-scope FIRs only; when no polygon is loaded for the area
// (boundary dataset = operator item AMB-28), the geometry is rebuilt from the in-scope FIRs alone (convex hull + 150 m).
import type { AnalyticsClient } from "../analytics/client";
import { boundarySql, containingDistrict, districtsUnder, levelOf, type Db } from "../geo/area";
import { mvQuery, type Provenance } from "../routes/fr011-common";

export type Method = "DBSCAN" | "KMEANS" | "KDE";
export const FRESH_MS = 26 * 3600_000;

export interface Batch {
  area: string;
  modelVersionId: string;
  computedAt: Date;
}

export interface LayerFeature {
  type: "Feature";
  geometry: unknown;
  properties: Record<string, unknown>;
}

export interface StoredLayerInput {
  area: string;
  windowDays: number;
  method: Method;
  head: string | null;
  scope: string[];
  now: Date;
  /** on-demand AN-001 (map reads); HOTSPOTS_ACTIVE passes null (steps 1, 2, 4, 5 only) */
  onDemand: { analytics: AnalyticsClient | null; userId: string } | null;
}

export interface StoredLayerResult {
  features: LayerFeature[];
  provenance: Provenance;
  /** false when no batch was found at all (HOTSPOTS_ACTIVE → null) */
  found: boolean;
}

async function latestBatch(db: Db, area: string, method: Method, head: string | null, windowDays: number | null): Promise<Batch | null> {
  const r = await db.query(
    `SELECT model_version_id, computed_at FROM analytics.hotspot_result
      WHERE area_path = $1::ltree AND method = $2 AND crime_head_cd IS NOT DISTINCT FROM $3::varchar
        AND ($4::int IS NULL OR window_to - window_from = make_interval(days => $4::int))
      ORDER BY computed_at DESC LIMIT 1`,
    [area, method, head, windowDays],
  );
  const row = r.rows[0];
  return row ? { area, modelVersionId: row.model_version_id, computedAt: row.computed_at } : null;
}

interface RawRow {
  result_id: string;
  cluster_no: number;
  fir_count: number;
  window_from: Date;
  window_to: Date;
  computed_at: Date;
  model_version_id: string;
  geometry: unknown;
}

const BATCH_FILTER = `h.area_path = $1::ltree AND h.method = $2 AND h.crime_head_cd IS NOT DISTINCT FROM $3::varchar AND h.computed_at = $4`;

/** Rows of one batch, as stored (batch area == requested area, or a district under a state/range area). */
async function batchRows(db: Db, b: Batch, method: Method, head: string | null): Promise<RawRow[]> {
  const r = await db.query(
    `SELECT h.result_id, h.cluster_no, h.fir_count, h.window_from, h.window_to, h.computed_at, h.model_version_id,
            ST_AsGeoJSON(h.geom, 6)::json AS geometry
       FROM analytics.hotspot_result h WHERE ${BATCH_FILTER} ORDER BY h.cluster_no`,
    [b.area, method, head, b.computedAt],
  );
  return r.rows;
}

/** D-5 step 5: rows of a containing-district batch, clipped to `area` and recounted over in-scope FIRs only. */
async function recountedRows(db: Db, b: Batch, method: Method, head: string | null, area: string, scope: string[]): Promise<RawRow[]> {
  const hasBoundary = (await db.query(`SELECT ${boundarySql(1)} IS NOT NULL AS ok`, [area])).rows[0]?.ok === true;
  const inScope = `k.node_path <@ $5::ltree AND k.node_path <@ ANY ($6::ltree[]) AND k.geo_precision = 'OCCURRENCE'
                   AND k.registered_at_utc >= x.window_from AND k.registered_at_utc < x.window_to
                   AND ($3::varchar IS NULL OR k.top_head = $3::varchar)`;
  const sql = hasBoundary
    ? `SELECT x.result_id, x.cluster_no, x.window_from, x.window_to, x.computed_at, x.model_version_id,
              ST_AsGeoJSON(x.cg, 6)::json AS geometry,
              (SELECT count(*) FROM analytics.mv_fir_kpi k WHERE ${inScope} AND ST_Covers(x.cg, k.geom))::int AS fir_count
         FROM (SELECT h.*, ST_Intersection(h.geom, ${boundarySql(5)}) AS cg FROM analytics.hotspot_result h WHERE ${BATCH_FILTER}) x
        WHERE x.cg IS NOT NULL AND NOT ST_IsEmpty(x.cg)
        ORDER BY x.cluster_no`
    : `SELECT x.result_id, x.cluster_no, x.window_from, x.window_to, x.computed_at, x.model_version_id,
              ST_AsGeoJSON(ST_Buffer(s.hull::geography, 150)::geometry, 6)::json AS geometry, s.n AS fir_count
         FROM (SELECT h.* FROM analytics.hotspot_result h WHERE ${BATCH_FILTER}) x
        CROSS JOIN LATERAL (SELECT count(*)::int AS n, ST_ConvexHull(ST_Collect(k.geom)) AS hull
                              FROM analytics.mv_fir_kpi k WHERE ${inScope} AND ST_Covers(x.geom, k.geom)) s
        ORDER BY x.cluster_no`;
  const r = await mvQuery(db, sql, [b.area, method, head, b.computedAt, area, scope]);
  return (r.rows as RawRow[]).filter((x) => x.fir_count > 0);
}

async function rowsFor(db: Db, b: Batch, i: StoredLayerInput): Promise<RawRow[]> {
  return b.area === i.area || b.area.startsWith(`${i.area}.`) ? batchRows(db, b, i.method, i.head) : recountedRows(db, b, i.method, i.head, i.area, i.scope);
}

function toFeatures(rows: RawRow[], method: Method): LayerFeature[] {
  const n = rows.length;
  return rows
    .filter((r) => r.geometry)
    .map((r) => {
      if (method === "KDE") {
        const rank = r.cluster_no;
        const heat = Math.max(1, Math.min(5, 5 - Math.floor((5 * (rank - 1)) / Math.max(1, n))));
        return { type: "Feature", geometry: r.geometry, properties: { density_rank: rank, fir_count: r.fir_count, heat_level: heat } };
      }
      return {
        type: "Feature",
        geometry: r.geometry,
        properties: {
          cluster_no: r.cluster_no,
          fir_count: r.fir_count,
          method,
          window_from: r.window_from.toISOString(),
          window_to: r.window_to.toISOString(),
          computed_at: r.computed_at.toISOString(),
          model_version_id: r.model_version_id,
        },
      };
    });
}

function provenanceOf(used: Batch[], stale: boolean): Provenance {
  if (used.length === 0) return { datasetProvenance: "synthetic", modelVersionId: null, computedAt: null, stale: true };
  const newest = used.reduce((a, b) => (b.computedAt > a.computedAt ? b : a));
  const oldest = used.reduce((a, b) => (b.computedAt < a.computedAt ? b : a));
  return { datasetProvenance: "synthetic", modelVersionId: newest.modelVersionId, computedAt: oldest.computedAt.toISOString(), stale };
}

export async function storedLayer(db: Db, i: StoredLayerInput): Promise<StoredLayerResult> {
  const fresh = (b: Batch) => b.computedAt.getTime() >= i.now.getTime() - FRESH_MS;
  const lvl = await levelOf(db, i.area);

  // multi-district: state / range / commissionerate / statewide unit
  if (lvl !== "DISTRICT" && lvl !== "SUB_DIVISION" && lvl !== "CIRCLE" && lvl !== "POLICE_STATION") {
    const districts = await districtsUnder(db, i.area);
    // latest batch per district in one statement (NFR-3: a state request must not loop 26 round trips)
    const lb = await db.query(
      `SELECT DISTINCT ON (h.area_path) h.area_path::text AS area, h.model_version_id, h.computed_at
         FROM analytics.hotspot_result h
        WHERE h.area_path = ANY ($1::ltree[]) AND h.method = $2 AND h.crime_head_cd IS NOT DISTINCT FROM $3::varchar
          AND h.window_to - h.window_from = make_interval(days => $4::int)
        ORDER BY h.area_path, h.computed_at DESC`,
      [districts, i.method, i.head, i.windowDays],
    );
    const used: Batch[] = lb.rows.map((x: { area: string; model_version_id: string; computed_at: Date }) => ({ area: x.area, modelVersionId: x.model_version_id, computedAt: x.computed_at }));
    const missing = districts.length === 0 || used.length < districts.length;
    const rows: RawRow[] = used.length
      ? (
          await db.query(
            `SELECT h.result_id, h.cluster_no, h.fir_count, h.window_from, h.window_to, h.computed_at, h.model_version_id, ST_AsGeoJSON(h.geom, 6)::json AS geometry
               FROM analytics.hotspot_result h
               JOIN unnest($1::text[], $2::timestamptz[]) AS b(area, at) ON h.area_path = b.area::ltree AND h.computed_at = b.at
              WHERE h.method = $3 AND h.crime_head_cd IS NOT DISTINCT FROM $4::varchar
              ORDER BY h.area_path, h.cluster_no`,
            [used.map((b) => b.area), used.map((b) => b.computedAt), i.method, i.head],
          )
        ).rows
      : [];
    const stale = missing || used.some((b) => !fresh(b));
    return { features: toFeatures(rows, i.method), provenance: provenanceOf(used, stale), found: used.length > 0 };
  }

  // single district (district or below)
  const targets = [i.area];
  if (lvl !== "DISTRICT") {
    const d = await containingDistrict(db, i.area);
    if (d) targets.push(d);
  }
  for (const t of targets) {
    const b = await latestBatch(db, t, i.method, i.head, i.windowDays);
    if (b && fresh(b)) return { features: toFeatures(await rowsFor(db, b, i), i.method), provenance: provenanceOf([b], false), found: true };
  }

  if (i.onDemand) {
    if (i.onDemand.analytics) {
      try {
        const res = await i.onDemand.analytics.computeHotspots(
          { kind: "officer", userId: i.onDemand.userId, scopePaths: i.scope },
          {
            areaPath: i.area,
            windowFrom: new Date(i.now.getTime() - i.windowDays * 86_400_000).toISOString(),
            windowTo: i.now.toISOString(),
            method: i.method,
            ...(i.head ? { crimeHead: i.head } : {}),
          },
          { timeoutMs: 10_000 },
        );
        const r = await db.query(
          `SELECT h.result_id, h.cluster_no, h.fir_count, h.window_from, h.window_to, h.computed_at, h.model_version_id,
                  ST_AsGeoJSON(h.geom, 6)::json AS geometry
             FROM analytics.hotspot_result h WHERE h.result_id = ANY ($1::uuid[]) AND h.area_path = $2::ltree ORDER BY h.cluster_no`,
          [res.resultIds ?? [], i.area],
        );
        const rows = r.rows as RawRow[];
        const b: Batch = { area: i.area, modelVersionId: rows[0]?.model_version_id ?? res.modelVersionId, computedAt: rows[0]?.computed_at ?? new Date(res.computedAt) };
        return { features: toFeatures(rows, i.method), provenance: provenanceOf([b], false), found: true };
      } catch {
        // AN-001 down / timeout / no model → fall through to the last stored layer (§5 row 7)
      }
    }
    for (const t of targets) {
      const b = await latestBatch(db, t, i.method, i.head, null);
      if (b) return { features: toFeatures(await rowsFor(db, b, i), i.method), provenance: provenanceOf([b], true), found: true };
    }
    return { features: [], provenance: provenanceOf([], true), found: false };
  }

  // no on-demand (HOTSPOTS_ACTIVE): latest batch with the same window regardless of age
  for (const t of targets) {
    const b = await latestBatch(db, t, i.method, i.head, i.windowDays);
    if (b) return { features: toFeatures(await rowsFor(db, b, i), i.method), provenance: provenanceOf([b], !fresh(b)), found: true };
  }
  return { features: [], provenance: provenanceOf([], true), found: false };
}
