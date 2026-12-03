// Map routes (LLD FR-011 §5; API-KAV-MAP-001..006; AUTH-KAV-MAP-001..006, SR-NODE-DESC; ADR-K11 / OI-21a: every crime
// layer — points, heat, hotspots, grid counts — is served here, scoped per caller; Martin serves boundaries only).
//   GET  /api/v1/map/incidents        live FIRs (latest version, ≤ 7 days, NONE excluded) from analytics.fir_event
//   GET  /api/v1/map/grid-counts      H3_7 / H3_8 / GRID_1KM / GRID_500M counts from analytics.mv_fir_kpi (GeoJSON | MVT)
//   GET  /api/v1/map/heatmap          stored KDE layer (D-5)
//   GET  /api/v1/map/hotspots         stored DBSCAN / KMEANS layer (D-5)
//   POST /api/v1/map/hotspots/compute on-demand AN-001 (sub-division and above), audited analytics.hotspots.compute
//   GET  /api/v1/map/data-quality     counts by geo_precision + consumer lag / DLQ size
// Every SQL reading FIRs filters `node_path <@ $area AND node_path <@ ANY($scope)` (MVs carry no RLS).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { cellToBoundary } from "h3-js";
import { assertWithinScope, KavachHttpError, principalFromSession } from "../auth/principal";
import { AnalyticsError, type AnalyticsClient } from "../analytics/client";
import { bboxOf } from "../geo/area";
import { HEAD_FORMAT } from "../geo/crime-heads";
import { storedLayer, type LayerFeature, type Method } from "../map/stored-layers";
import {
  ATTRIBUTION,
  OFFICER_ROLES,
  S,
  SUBDIV_UP_ROLES,
  badRequest,
  installErrorHandler,
  instantParam,
  intParam,
  mvProvenance,
  mvQuery,
  roleGuard,
  scoped,
} from "./fr011-common";

export interface MapRouteDeps {
  pool: Pool;
  analytics: AnalyticsClient | null;
  /** FR-009 consumerLag(kafka, pool, group); null when no broker is configured (api mode without KAFKA_BROKERS) */
  consumerLag: (() => Promise<{ consumerLagSeconds: number | null; dlqSize: number | null }>) | null;
  now: () => Date;
}

const DAY_MS = 86_400_000;
const areaQuery = (extra: Record<string, unknown> = {}) => ({
  type: "object",
  additionalProperties: false,
  required: ["areaPath"],
  properties: { areaPath: S.nodePath, ...extra },
});

function headParam(raw: string | undefined): string | null {
  if (raw === undefined || raw === "") return null;
  if (!HEAD_FORMAT.test(raw)) throw badRequest("crimeHead is not a crime-head code");
  return raw;
}

function layer(features: LayerFeature[], provenance: unknown) {
  return { type: "FeatureCollection", features, provenance, attribution: ATTRIBUTION };
}

// ── grid counts (D-6) ──
type Cell = "H3_7" | "H3_8" | "GRID_1KM" | "GRID_500M";
interface CellRow {
  cell: string;
  count: number;
  countStation: number;
  geometry: { type: "Polygon"; coordinates: number[][][] } | unknown;
}

async function gridCells(pool: Pool, cell: Cell, area: string, scope: string[], from: Date, to: Date, head: string | null): Promise<CellRow[]> {
  const where = `registered_at_utc >= $1 AND registered_at_utc < $2 AND node_path <@ $3::ltree AND node_path <@ ANY ($4::ltree[])
                 AND geo_precision <> 'NONE' AND geom IS NOT NULL AND ($5::varchar IS NULL OR crime_head_cd = $5::varchar OR top_head = $5::varchar)`;
  if (cell === "H3_7" || cell === "H3_8") {
    const col = cell === "H3_7" ? "h3_r7" : "h3_r8";
    const r = await mvQuery(pool, 
      `SELECT ${col} AS cell, count(*)::int AS n, count(*) FILTER (WHERE geo_precision = 'STATION')::int AS n_station
         FROM analytics.mv_fir_kpi WHERE ${where} AND ${col} IS NOT NULL GROUP BY ${col} ORDER BY ${col}`,
      [from, to, area, scope, head],
    );
    return r.rows.map((x: { cell: string; n: number; n_station: number }) => {
      const ring = cellToBoundary(x.cell, true).map(([lng, lat]) => [Number(lng.toFixed(6)), Number(lat.toFixed(6))]);
      ring.push([...ring[0]]);
      return { cell: x.cell, count: x.n, countStation: x.n_station, geometry: { type: "Polygon", coordinates: [ring] } };
    });
  }
  const s = cell === "GRID_1KM" ? 1000 : 500;
  const r = await mvQuery(pool, 
    `WITH c AS (SELECT floor(ST_X(ST_Transform(geom, 3857)) / $6) AS gx, floor(ST_Y(ST_Transform(geom, 3857)) / $6) AS gy, geo_precision
                  FROM analytics.mv_fir_kpi WHERE ${where})
     SELECT gx::bigint, gy::bigint, count(*)::int AS n, count(*) FILTER (WHERE geo_precision = 'STATION')::int AS n_station,
            ST_AsGeoJSON(ST_Transform(ST_MakeEnvelope(gx * $6, gy * $6, (gx + 1) * $6, (gy + 1) * $6, 3857), 4326), 6)::json AS geometry
       FROM c GROUP BY gx, gy ORDER BY gx, gy`,
    [from, to, area, scope, head, s],
  );
  return r.rows.map((x: { gx: string; gy: string; n: number; n_station: number; geometry: unknown }) => ({
    cell: `${x.gx}:${x.gy}`,
    count: x.n,
    countStation: x.n_station,
    geometry: x.geometry,
  }));
}

/** The most zoomed-in tile (z ≤ 14) whose envelope contains the whole bbox. */
export function tileContaining(b: [number, number, number, number]): { z: number; x: number; y: number } {
  const tx = (lon: number, z: number) => Math.floor(((lon + 180) / 360) * 2 ** z);
  const ty = (lat: number, z: number) => {
    const r = (lat * Math.PI) / 180;
    return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
  };
  let best = { z: 0, x: 0, y: 0 };
  for (let z = 0; z <= 14; z++) {
    const x0 = tx(b[0], z);
    const x1 = tx(b[2], z);
    const y0 = ty(b[3], z);
    const y1 = ty(b[1], z);
    if (x0 !== x1 || y0 !== y1) break;
    best = { z, x: x0, y: y0 };
  }
  return best;
}

export async function registerMapRoutes(app: FastifyInstance, deps: MapRouteDeps): Promise<void> {
  await app.register(async (scope) => {
    installErrorHandler(scope);
    const officers = { preValidation: roleGuard(OFFICER_ROLES) };

    // API-KAV-MAP-001 (AC-011-1, D-16)
    scope.get(
      "/api/v1/map/incidents",
      { ...officers, schema: { querystring: areaQuery({ from: S.dateTime, to: S.dateTime, crimeHead: { type: "string", maxLength: 200 } }) } },
      async (req: FastifyRequest) => {
        const { scope: sc } = scoped(req);
        const q = req.query as { areaPath: string; from?: string; to?: string; crimeHead?: string };
        assertWithinScope(q.areaPath, sc);
        const now = deps.now();
        const to = instantParam(q.to, "to") ?? now;
        const from = instantParam(q.from, "from") ?? new Date(to.getTime() - DAY_MS);
        if (!(from < to) || to.getTime() - from.getTime() > 7 * DAY_MS) throw badRequest("from must be before to and the window at most 7 days");
        const heads = q.crimeHead ? q.crimeHead.split(",").map((h) => h.trim()) : null;
        if (heads && (heads.length > 20 || heads.some((h) => !HEAD_FORMAT.test(h)))) throw badRequest("crimeHead must be crime-head codes");
        const r = await deps.pool.query(
          // security review S1: the LATEST version of each candidate FIR is chosen first and only then filtered by window
          // and scope — a FIR transferred out of the caller's jurisdiction (or re-dated) never shows an older in-scope version
          `WITH cand AS (SELECT DISTINCT e.fir_id FROM analytics.fir_event e
                          WHERE e.registered_at_utc >= $1 AND e.registered_at_utc < $2
                            AND e.node_path <@ $3::ltree AND e.node_path <@ ANY ($4::ltree[]))
           SELECT cur.fir_id, cur.crime_head_cd, cur.ps_cd, cur.geo_precision, cur.registered_at_utc, ST_AsGeoJSON(cur.geom, 6)::json AS geometry
             FROM (SELECT DISTINCT ON (e.fir_id) e.fir_id, e.crime_head_cd, e.ps_cd, e.geo_precision, e.registered_at_utc, e.geom, e.node_path
                     FROM analytics.fir_event e JOIN cand USING (fir_id)
                    ORDER BY e.fir_id, e.record_version DESC) cur
            WHERE cur.registered_at_utc >= $1 AND cur.registered_at_utc < $2
              AND cur.node_path <@ $3::ltree AND cur.node_path <@ ANY ($4::ltree[])
              AND cur.geo_precision <> 'NONE' AND cur.geom IS NOT NULL
              AND ($5::text[] IS NULL OR cur.crime_head_cd = ANY ($5) OR split_part(cur.crime_head_cd, '_', 1) = ANY ($5))
            ORDER BY cur.registered_at_utc DESC
            LIMIT 10000`,
          [from, to, q.areaPath, sc, heads],
        );
        const features = r.rows.map((x: { fir_id: string; crime_head_cd: string; ps_cd: string; geo_precision: string; registered_at_utc: Date; geometry: unknown }) => ({
          type: "Feature" as const,
          geometry: x.geometry,
          properties: { fir_id: Number(x.fir_id), crime_head_cd: x.crime_head_cd, ps_cd: x.ps_cd, geo_precision: x.geo_precision, registered_at: x.registered_at_utc.toISOString() },
        }));
        return layer(features, { datasetProvenance: "synthetic", modelVersionId: null, computedAt: now.toISOString(), stale: false });
      },
    );

    // API-KAV-MAP-006 (D-6)
    scope.get(
      "/api/v1/map/grid-counts",
      {
        ...officers,
        schema: {
          querystring: areaQuery({
            windowDays: S.int,
            cell: { type: "string", enum: ["H3_7", "H3_8", "GRID_1KM", "GRID_500M"] },
            crimeHead: S.head,
            format: { type: "string", enum: ["geojson", "mvt"] },
            z: S.int,
            x: S.int,
            y: S.int,
          }),
        },
      },
      async (req: FastifyRequest, reply: FastifyReply) => {
        const { scope: sc } = scoped(req);
        const q = req.query as { areaPath: string; windowDays?: string; cell?: Cell; crimeHead?: string; format?: string; z?: string; x?: string; y?: string };
        assertWithinScope(q.areaPath, sc);
        const days = intParam(q.windowDays, "windowDays", 30, 1, 365);
        const head = headParam(q.crimeHead);
        const now = deps.now();
        const cells = await gridCells(deps.pool, q.cell ?? "H3_8", q.areaPath, sc, new Date(now.getTime() - days * DAY_MS), now, head);
        if (q.format === "mvt") {
          let tile: { z: number; x: number; y: number };
          if (q.z !== undefined || q.x !== undefined || q.y !== undefined) {
            if (q.z === undefined || q.x === undefined || q.y === undefined) throw badRequest("z, x and y go together");
            const z = intParam(q.z, "z", 0, 0, 16);
            const lim = 2 ** z - 1;
            tile = { z, x: intParam(q.x, "x", 0, 0, lim), y: intParam(q.y, "y", 0, 0, lim) };
          } else {
            tile = tileContaining(await bboxOf(deps.pool, q.areaPath));
          }
          const r = await deps.pool.query(
            `SELECT ST_AsMVT(t, 'grid_counts', 4096, 'geom') AS mvt FROM (
               SELECT c->>'cell' AS cell, (c->>'count')::int AS count, (c->>'countStation')::int AS count_station,
                      ST_AsMVTGeom(ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON(c->>'g'), 4326), 3857), ST_TileEnvelope($2, $3, $4)) AS geom
                 FROM jsonb_array_elements($1::jsonb) c) t
             WHERE t.geom IS NOT NULL`,
            [JSON.stringify(cells.map((c) => ({ cell: c.cell, count: c.count, countStation: c.countStation, g: JSON.stringify(c.geometry) }))), tile.z, tile.x, tile.y],
          );
          return reply
            .header("Content-Type", "application/vnd.mapbox-vector-tile")
            .header("X-Tile", `${tile.z}/${tile.x}/${tile.y}`)
            .send(r.rows[0]?.mvt ?? Buffer.alloc(0));
        }
        const features = cells.map((c) => ({ type: "Feature" as const, geometry: c.geometry, properties: { cell: c.cell, count: c.count, count_station: c.countStation } }));
        return layer(features, await mvProvenance(deps.pool, now));
      },
    );

    // API-KAV-MAP-002 / 003 (D-5)
    const stored = (method: (q: Record<string, string | undefined>) => Method) => async (req: FastifyRequest) => {
      const { principal, scope: sc } = scoped(req);
      const q = req.query as Record<string, string | undefined> & { areaPath: string };
      assertWithinScope(q.areaPath, sc);
      const res = await storedLayer(deps.pool, {
        area: q.areaPath,
        windowDays: intParam(q.windowDays, "windowDays", 30, 1, 365),
        method: method(q),
        head: headParam(q.crimeHead),
        scope: sc,
        now: deps.now(),
        onDemand: { analytics: deps.analytics, userId: principal.username },
      });
      return layer(res.features, res.provenance);
    };
    scope.get("/api/v1/map/heatmap", { ...officers, schema: { querystring: areaQuery({ windowDays: S.int, crimeHead: S.head }) } }, stored(() => "KDE"));
    scope.get(
      "/api/v1/map/hotspots",
      { ...officers, schema: { querystring: areaQuery({ windowDays: S.int, crimeHead: S.head, method: { type: "string", enum: ["DBSCAN", "KMEANS"] } }) } },
      stored((q) => (q.method === "KMEANS" ? "KMEANS" : "DBSCAN")),
    );

    // API-KAV-MAP-004
    scope.post(
      "/api/v1/map/hotspots/compute",
      {
        preValidation: roleGuard(SUBDIV_UP_ROLES),
        config: { auditAction: "analytics.hotspots.compute" },
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: ["areaPath", "windowDays", "method"],
            properties: {
              areaPath: S.nodePath,
              windowDays: { type: "integer", minimum: 1, maximum: 365 },
              method: { type: "string", enum: ["DBSCAN", "KMEANS"] },
              crimeHead: S.head,
              params: { type: "object" },
            },
          },
        },
      },
      async (req: FastifyRequest) => {
        const b = req.body as { areaPath: string; windowDays: number; method: "DBSCAN" | "KMEANS"; crimeHead?: string; params?: Record<string, unknown> };
        req.auditDetail = { areaPath: b.areaPath, method: b.method, windowDays: b.windowDays, crimeHead: b.crimeHead ?? null };
        const { principal, scope: sc } = scoped(req);
        assertWithinScope(b.areaPath, sc);
        const head = headParam(b.crimeHead);
        const params = validateParams(b.method, b.params);
        if (!deps.analytics) throw new AnalyticsError("ANALYTICS_UNAVAILABLE", 503, "analytics is not configured", "UPSTREAM_DOWN");
        const now = deps.now();
        const res = await deps.analytics.computeHotspots(
          { kind: "officer", userId: principal.username, scopePaths: sc },
          {
            areaPath: b.areaPath,
            windowFrom: new Date(now.getTime() - b.windowDays * DAY_MS).toISOString(),
            windowTo: now.toISOString(),
            method: b.method,
            ...(head ? { crimeHead: head } : {}),
            ...(params ? { params } : {}),
          },
          { timeoutMs: 10_000 },
        );
        const r = await deps.pool.query(
          `SELECT h.cluster_no, h.fir_count, h.window_from, h.window_to, h.computed_at, h.model_version_id, ST_AsGeoJSON(h.geom, 6)::json AS geometry
             FROM analytics.hotspot_result h WHERE h.result_id = ANY ($1::uuid[]) AND h.area_path = $2::ltree ORDER BY h.cluster_no`,
          [res.resultIds ?? [], b.areaPath],
        );
        const features = r.rows.map((x: { cluster_no: number; fir_count: number; window_from: Date; window_to: Date; computed_at: Date; model_version_id: string; geometry: unknown }) => ({
          type: "Feature" as const,
          geometry: x.geometry,
          properties: {
            cluster_no: x.cluster_no,
            fir_count: x.fir_count,
            method: b.method,
            window_from: x.window_from.toISOString(),
            window_to: x.window_to.toISOString(),
            computed_at: x.computed_at.toISOString(),
            model_version_id: x.model_version_id,
          },
        }));
        req.auditDetail = { ...req.auditDetail, resultCount: features.length };
        return layer(features, { datasetProvenance: "synthetic", modelVersionId: res.modelVersionId ?? null, computedAt: res.computedAt ?? now.toISOString(), stale: false });
      },
    );

    // API-KAV-MAP-005 (§5 row 5): officers scoped; platform administrator aggregate counts for 'ap' only
    scope.get(
      "/api/v1/map/data-quality",
      { preValidation: roleGuard([...OFFICER_ROLES, "platform_administrator"]), schema: { querystring: areaQuery({ windowDays: S.int }) } },
      async (req: FastifyRequest) => {
        const p = principalFromSession(req.authUser);
        const q = req.query as { areaPath: string; windowDays?: string };
        let sc: string[] | null;
        const isOfficer = p?.roles.some((r) => (OFFICER_ROLES as readonly string[]).includes(r)) ?? false;
        if (!isOfficer && p?.isPlatformAdmin) {
          if (q.areaPath !== "ap") throw new KavachHttpError(403, "OUT_OF_SCOPE", "Administrators see state-wide counts only");
          sc = null;
        } else {
          sc = scoped(req).scope;
          assertWithinScope(q.areaPath, sc);
        }
        const days = intParam(q.windowDays, "windowDays", 30, 1, 365);
        const now = deps.now();
        const r = await mvQuery(deps.pool, 
          `SELECT geo_precision, count(*)::int AS n FROM analytics.mv_fir_kpi
            WHERE node_path <@ $1::ltree AND ($2::ltree[] IS NULL OR node_path <@ ANY ($2)) AND registered_at_utc >= $3 AND registered_at_utc < $4
            GROUP BY geo_precision`,
          [q.areaPath, sc, new Date(now.getTime() - days * DAY_MS), now],
        );
        const counts = { OCCURRENCE: 0, STATION: 0, NONE: 0 } as Record<string, number>;
        for (const x of r.rows as Array<{ geo_precision: string; n: number }>) counts[x.geo_precision] = x.n;
        let lag: { consumerLagSeconds: number | null; dlqSize: number | null } = { consumerLagSeconds: null, dlqSize: null };
        if (deps.consumerLag) {
          lag = await Promise.race([
            deps.consumerLag().catch(() => ({ consumerLagSeconds: null, dlqSize: null })),
            new Promise<typeof lag>((res) => setTimeout(() => res({ consumerLagSeconds: null, dlqSize: null }), 2000).unref()),
          ]);
        }
        return { counts, consumerLagSeconds: lag.consumerLagSeconds, dlqSize: lag.dlqSize, provenance: await mvProvenance(deps.pool, now) };
      },
    );
  });
}

/** AN-001 parameter bounds (LLD §5.4, A-8): DBSCAN eps_m 100..2000, min_pts 3..50; KMEANS k_div 10..200. */
function validateParams(method: "DBSCAN" | "KMEANS", params: Record<string, unknown> | undefined): Record<string, number> | null {
  if (params === undefined) return null;
  const allowed: Record<string, [number, number]> = method === "DBSCAN" ? { eps_m: [100, 2000], min_pts: [3, 50] } : { k_div: [10, 200] };
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(params)) {
    const range = allowed[k];
    if (!range) throw badRequest(`params.${k} is not a ${method} parameter`);
    if (typeof v !== "number" || !Number.isFinite(v) || v < range[0] || v > range[1] || (k !== "eps_m" && !Number.isInteger(v))) {
      throw badRequest(`params.${k} must be ${range[0]}..${range[1]}`);
    }
    out[k] = v;
  }
  return out;
}
