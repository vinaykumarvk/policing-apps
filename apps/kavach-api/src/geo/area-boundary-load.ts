// AM-P16-BOUNDARY (P19): load OpenStreetMap (ODbL-1.0) state/district boundaries into analytics.area_boundary.
// Input = deploy/kavach-demo/boundaries/ap-districts.osm.geojson (built by that directory's open-source pipeline).
// Pure validation here (unit-tested); the DB write takes a caller-owned client/transaction (scripts/load-area-boundaries.ts).
import { LEVELS, NODE_PATH_RE, type Db } from "./area";

export const OSM_LICENCE = "ODbL-1.0";
export const OSM_ATTRIBUTION = "© OpenStreetMap contributors";

export interface BoundaryRow {
  nodePath: string;
  level: string;
  nameEn: string;
  nameTe: string;
  osmRelationId: number;
  source: string;
  geometry: string; // GeoJSON geometry text (Polygon | MultiPolygon, EPSG:4326)
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

/** Validate the derived GeoJSON; throws listing every problem (nothing is written when anything is wrong). */
export function parseBoundaryFile(text: string): { snapshot: string; rows: BoundaryRow[] } {
  let doc: any;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error("boundary file: not JSON");
  }
  const problems: string[] = [];
  if (doc?.type !== "FeatureCollection" || !Array.isArray(doc.features)) throw new Error("boundary file: not a GeoJSON FeatureCollection");
  const meta = doc.metadata ?? {};
  if (meta.licence !== OSM_LICENCE) problems.push(`metadata.licence must be ${OSM_LICENCE}`);
  if (meta.attribution !== OSM_ATTRIBUTION) problems.push(`metadata.attribution must be "${OSM_ATTRIBUTION}"`);
  const snapshot = str(meta.snapshot);
  if (!snapshot || Number.isNaN(Date.parse(snapshot))) problems.push("metadata.snapshot must be an ISO date");
  const seen = new Set<string>();
  const rows: BoundaryRow[] = [];
  doc.features.forEach((f: any, i: number) => {
    const p = f?.properties ?? {};
    const nodePath = str(p.node_path);
    const level = str(p.level);
    const nameEn = str(p.name_en);
    const nameTe = str(p.name_te);
    const rel = p.osm_relation_id;
    const g = f?.geometry;
    const where = `feature ${i}${nodePath ? ` (${nodePath})` : ""}`;
    if (!nodePath || !NODE_PATH_RE.test(nodePath)) problems.push(`${where}: invalid node_path`);
    if (!level || !(LEVELS as readonly string[]).includes(level)) problems.push(`${where}: invalid level`);
    if (!nameEn || !nameTe) problems.push(`${where}: name_en and name_te are required`);
    if (!Number.isInteger(rel) || rel <= 0) problems.push(`${where}: osm_relation_id must be a positive integer`);
    if (!g || (g.type !== "Polygon" && g.type !== "MultiPolygon") || !Array.isArray(g.coordinates) || g.coordinates.length === 0) {
      problems.push(`${where}: geometry must be a non-empty Polygon or MultiPolygon`);
    }
    if (nodePath && seen.has(nodePath)) problems.push(`${where}: duplicate node_path`);
    if (nodePath) seen.add(nodePath);
    if (nodePath && level && nameEn && nameTe && Number.isInteger(rel) && g) {
      rows.push({
        nodePath, level, nameEn, nameTe, osmRelationId: rel, geometry: JSON.stringify(g),
        source: `OpenStreetMap via Overpass API, snapshot ${snapshot ?? "?"}, relation ${rel}`,
      });
    }
  });
  if (rows.length === 0 && problems.length === 0) problems.push("no features");
  if (problems.length) throw new Error(`boundary file: ${problems.join("; ")}`);
  return { snapshot: snapshot as string, rows };
}

/**
 * Upsert the rows into analytics.area_boundary on the caller's client (run it inside a transaction).
 * When kavach.hierarchy_node_ref has rows, every node_path must exist there with the same level (fail closed).
 * Every stored polygon must be valid (ST_IsValid) — otherwise the caller's transaction must roll back.
 */
export async function loadAreaBoundaries(db: Db, rows: BoundaryRow[]): Promise<{ upserted: number }> {
  const ref = await db.query("SELECT count(*)::int AS n FROM kavach.hierarchy_node_ref");
  if (ref.rows[0].n > 0) {
    const r = await db.query(
      `SELECT u.p FROM unnest($1::text[], $2::text[]) AS u(p, l)
         LEFT JOIN kavach.hierarchy_node_ref h ON h.node_path = u.p::ltree AND h.level = u.l
        WHERE h.node_path IS NULL ORDER BY 1`,
      [rows.map((x) => x.nodePath), rows.map((x) => x.level)],
    );
    if (r.rows.length) throw new Error(`node paths not in kavach.hierarchy_node_ref (or level differs): ${r.rows.map((x: { p: string }) => x.p).join(", ")}`);
  }
  await db.query(
    `INSERT INTO analytics.area_boundary (node_path, level, name_en, name_te, geom, source, licence, is_synthetic)
     SELECT u.p::ltree, u.l, u.en, u.te, ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON(u.g), 4326)), u.src, $7, false
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS u(p, l, en, te, g, src)
     ON CONFLICT (node_path) DO UPDATE SET level = EXCLUDED.level, name_en = EXCLUDED.name_en, name_te = EXCLUDED.name_te,
       geom = EXCLUDED.geom, source = EXCLUDED.source, licence = EXCLUDED.licence, is_synthetic = false`,
    [rows.map((x) => x.nodePath), rows.map((x) => x.level), rows.map((x) => x.nameEn), rows.map((x) => x.nameTe),
      rows.map((x) => x.geometry), rows.map((x) => x.source), OSM_LICENCE],
  );
  const bad = await db.query(
    "SELECT node_path::text AS p FROM analytics.area_boundary WHERE node_path::text = ANY ($1::text[]) AND NOT ST_IsValid(geom) ORDER BY 1",
    [rows.map((x) => x.nodePath)],
  );
  if (bad.rows.length) throw new Error(`invalid polygons after load: ${bad.rows.map((x: { p: string }) => x.p).join(", ")}`);
  return { upserted: rows.length };
}
