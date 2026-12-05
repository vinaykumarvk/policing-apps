/**
 * OSM boundary loader (AM-P16-BOUNDARY, P19; FR-011 O-1, CAV-B01).
 *   npx tsx apps/kavach-api/scripts/load-area-boundaries.ts --file deploy/kavach-demo/boundaries/ap-districts.osm.geojson [--dry-run]
 *   bundle: node apps/kavach-api/dist/scripts/load-area-boundaries.js --file <mounted geojson>
 * Validates the derived GeoJSON (licence ODbL-1.0, attribution, snapshot, node paths, levels, names, geometry), then in ONE
 * transaction upserts analytics.area_boundary (source = "OpenStreetMap via Overpass API, snapshot <date>, relation <id>",
 * licence ODbL-1.0, is_synthetic false). Fails closed when a node path is not in kavach.hierarchy_node_ref (when loaded)
 * or a stored polygon is invalid. --dry-run validates the file only (no database).
 * Database: KAVACH_DATABASE_URL — at install time the kavach migrator login (owner of analytics.area_boundary).
 * Run after load-hierarchy-ref.ts.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { createKavachPool } from "../src/db";
import { loadAreaBoundaries, OSM_ATTRIBUTION, parseBoundaryFile } from "../src/geo/area-boundary-load";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--file");
  const file = i >= 0 ? argv[i + 1] : undefined;
  const dryRun = argv.includes("--dry-run");
  if (!file) {
    console.error("usage: load-area-boundaries.ts --file <ap-districts.osm.geojson> [--dry-run]");
    process.exit(2);
  }
  const { snapshot, rows } = parseBoundaryFile(readFileSync(path.resolve(file), "utf8"));
  if (dryRun) {
    console.log(JSON.stringify({ valid: true, features: rows.length, snapshot, attribution: OSM_ATTRIBUTION }));
    return;
  }
  const url = process.env.KAVACH_DATABASE_URL;
  if (!url) {
    console.error("FATAL: KAVACH_DATABASE_URL must be set");
    process.exit(1);
  }
  const pool = createKavachPool(url);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await loadAreaBoundaries(c, rows);
    await c.query("COMMIT");
    console.log(JSON.stringify({ upserted: r.upserted, snapshot, licence: "ODbL-1.0", attribution: OSM_ATTRIBUTION }));
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`load-area-boundaries failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
