// Hierarchy / area helpers (LLD FR-011 §4 "area.ts", D-4, F-018; §8.3 bbox). Levels and the containing district come
// from kavach.hierarchy_node_ref (level = 'DISTRICT', never path depth); polygons from analytics.area_boundary.
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { KavachHttpError } from "../auth/principal";

export type Db = Pick<Pool | PoolClient, "query">;

export const LEVELS = ["STATE", "RANGE", "COMMISSIONERATE", "DISTRICT", "SUB_DIVISION", "CIRCLE", "POLICE_STATION", "STATEWIDE_UNIT"] as const;
export type HierarchyLevel = (typeof LEVELS)[number];
export const NODE_PATH_RE = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;
/** AP bounding box (FR-009 §5.2) when no boundary polygon is loaded. */
export const AP_BBOX: [number, number, number, number] = [76.5, 12.5, 85.0, 19.5];

export async function levelOf(db: Db, path: string): Promise<HierarchyLevel> {
  const r = await db.query("SELECT level FROM kavach.hierarchy_node_ref WHERE node_path = $1::ltree", [path]);
  if (!r.rows[0]) throw new KavachHttpError(400, "VALIDATION_ERROR", "unknown node");
  return r.rows[0].level as HierarchyLevel;
}

export async function containingDistrict(db: Db, path: string): Promise<string | null> {
  const r = await db.query(
    "SELECT node_path::text AS p FROM kavach.hierarchy_node_ref WHERE level = 'DISTRICT' AND $1::ltree <@ node_path ORDER BY nlevel(node_path) DESC LIMIT 1",
    [path],
  );
  return r.rows[0]?.p ?? null;
}

export async function districtsUnder(db: Db, path: string): Promise<string[]> {
  const r = await db.query("SELECT node_path::text AS p FROM kavach.hierarchy_node_ref WHERE level = 'DISTRICT' AND node_path <@ $1::ltree ORDER BY node_path", [path]);
  return r.rows.map((x: { p: string }) => x.p);
}

export async function nodeNames(db: Db, path: string): Promise<{ nameEn: string | null; nameTe: string | null }> {
  const r = await db.query("SELECT name_en, name_te FROM kavach.hierarchy_node_ref WHERE node_path = $1::ltree", [path]);
  return { nameEn: r.rows[0]?.name_en ?? null, nameTe: r.rows[0]?.name_te ?? null };
}

/**
 * SQL expression (geometry) of the boundary of the node bound at `$n`: its own polygon, else the union of the polygons
 * below it. NULL when nothing is loaded.
 */
export function boundarySql(n: number): string {
  return `(SELECT g FROM (SELECT geom AS g, 0 AS o FROM analytics.area_boundary WHERE node_path = $${n}::ltree
             UNION ALL
             SELECT ST_Multi(ST_Union(geom)), 1 FROM analytics.area_boundary WHERE node_path <@ $${n}::ltree) b
           WHERE g IS NOT NULL ORDER BY o LIMIT 1)`;
}

/** [minLon, minLat, maxLon, maxLat] of the polygons at or below the node; AP box when none is loaded (§8.3). */
export async function bboxOf(db: Db, path: string): Promise<[number, number, number, number]> {
  const r = await db.query(
    `SELECT ST_XMin(b) AS x0, ST_YMin(b) AS y0, ST_XMax(b) AS x1, ST_YMax(b) AS y1
       FROM (SELECT ST_Extent(geom)::box2d AS b FROM analytics.area_boundary WHERE node_path <@ $1::ltree) x`,
    [path],
  );
  const b = r.rows[0];
  if (!b || b.x0 === null) return AP_BBOX;
  return [Number(b.x0), Number(b.y0), Number(b.x1), Number(b.y1)];
}

// ── kavach.hierarchy_node_ref loader (LLD FR-011 §3.3; used by scripts/load-hierarchy-ref.ts and test setup) ──
export interface HierarchyFileNode {
  path?: unknown;
  level?: unknown;
  code?: unknown;
  name_en?: unknown;
  name_te?: unknown;
  cctns_ps_cd?: unknown;
}

export interface LoadResult {
  upserted: number;
  absentFromFile: string[];
  source: string;
}

/** Validates every node first (any invalid → throws, nothing written); one transaction for all upserts. */
export function validateHierarchyNodes(nodes: unknown): Array<{ path: string; level: HierarchyLevel; code: string; nameEn: string; nameTe: string; psCd: string | null }> {
  if (!Array.isArray(nodes) || nodes.length === 0) throw new Error("hierarchy file: nodes[] missing or empty");
  return nodes.map((raw: HierarchyFileNode, i) => {
    const s = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : null);
    const path = s(raw?.path);
    const level = s(raw?.level);
    const code = s(raw?.code);
    const nameEn = s(raw?.name_en);
    const nameTe = s(raw?.name_te);
    if (!path || !NODE_PATH_RE.test(path) || !level || !(LEVELS as readonly string[]).includes(level) || !code || !nameEn || !nameTe) {
      throw new Error(`hierarchy file: node ${i} lacks a valid path, level, code, name_en or name_te`);
    }
    const psCd = level === "POLICE_STATION" ? s(raw?.cctns_ps_cd) : null;
    return { path, level: level as HierarchyLevel, code, nameEn, nameTe, psCd };
  });
}

export async function loadHierarchyRef(pool: Pool, fileText: string): Promise<LoadResult> {
  const parsed = JSON.parse(fileText) as { nodes?: unknown };
  const nodes = validateHierarchyNodes(parsed.nodes);
  const source = `ap-hierarchy.json sha256:${createHash("sha256").update(fileText).digest("hex")}`;
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(
      `INSERT INTO kavach.hierarchy_node_ref (node_path, level, code, name_en, name_te, ps_cd, source)
       SELECT u.p::ltree, u.l, u.c, u.en, u.te, u.ps, $7
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS u(p, l, c, en, te, ps)
       ON CONFLICT (node_path) DO UPDATE SET level = EXCLUDED.level, code = EXCLUDED.code, name_en = EXCLUDED.name_en,
         name_te = EXCLUDED.name_te, ps_cd = EXCLUDED.ps_cd, source = EXCLUDED.source, loaded_at = now()`,
      [nodes.map((n) => n.path), nodes.map((n) => n.level), nodes.map((n) => n.code), nodes.map((n) => n.nameEn), nodes.map((n) => n.nameTe), nodes.map((n) => n.psCd), source],
    );
    const absent = await c.query("SELECT node_path::text AS p FROM kavach.hierarchy_node_ref WHERE NOT (node_path::text = ANY ($1::text[])) ORDER BY 1", [
      nodes.map((n) => n.path),
    ]);
    await c.query("COMMIT");
    return { upserted: nodes.length, absentFromFile: absent.rows.map((r: { p: string }) => r.p), source };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}
