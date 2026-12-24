// AP hierarchy seed (LLD FR-008 §4, D-1). The ONLY hierarchy source is the simulator's committed
// apps/cctns-simulator/data/ap-hierarchy.json (FR-002 §4.2), loaded verbatim, plus apps/platform-api/seed/
// ap-statewide-units.json. Station paths are never derived here (they must agree byte-for-byte across RLS,
// enrichment and postings). One transaction: a moved node or a trigger failure (HIERARCHY_PATH_INVALID) rolls
// everything back and the migrate run exits non-zero.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Pool } from "pg";

export interface HierarchySeedNode {
  node_id: string;
  code: string;
  level: string;
  name_en: string;
  name_te: string;
  parent_code: string | null;
  path: string;
  cctns_ps_cd: string | null;
  latitude: number | null;
  longitude: number | null;
  coords_withheld?: boolean;
}

export interface SeedHierarchyOptions {
  hierarchyFile?: string;
  statewideFile?: string;
  /** Made-up Telangana tree for the RAISE-112 demo; default: PLATFORM_SEED_TS_DEMO=true. Off → its nodes are deactivated. */
  telanganaDemo?: boolean;
  log?: (m: string) => void;
}

export interface SeedHierarchyResult {
  upserted: number;
  deactivated: number;
}

/** §4.1 step 1: container copy first, then the monorepo file. */
export function resolveHierarchyFile(explicit?: string): string {
  if (explicit) return explicit;
  const candidates = [
    resolve(__dirname, "../../seed/ap-hierarchy.json"),
    resolve(__dirname, "../../../cctns-simulator/data/ap-hierarchy.json"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error("hierarchy seed file not found");
  return found;
}

export function resolveStatewideFile(explicit?: string): string {
  if (explicit) return explicit;
  const file = resolve(__dirname, "../../seed/ap-statewide-units.json");
  if (!existsSync(file)) throw new Error("state-wide units seed file not found");
  return file;
}

export function resolveTelanganaDemoFile(): string {
  return resolve(__dirname, "../../seed/ts-demo-hierarchy.json");
}

function readNodes(file: string): HierarchySeedNode[] {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; nodes?: unknown };
  if (parsed.version !== 1 || !Array.isArray(parsed.nodes)) {
    throw new Error(`hierarchy seed file ${file}: expected {version: 1, nodes: [...]}`);
  }
  return parsed.nodes as HierarchySeedNode[];
}

/** §4.1 step 2: parents first (nlevel, then path); the state-wide units directly after the STATE node. */
export function loadSeedNodes(hierarchyFile: string, statewideFile: string): HierarchySeedNode[] {
  const nlevel = (path: string) => path.split(".").length;
  const main = readNodes(hierarchyFile).sort((a, b) => nlevel(a.path) - nlevel(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const statewide = readNodes(statewideFile);
  const stateIndex = main.findIndex((n) => n.level === "STATE");
  if (stateIndex < 0) throw new Error("hierarchy seed file has no STATE node");
  return [...main.slice(0, stateIndex + 1), ...statewide, ...main.slice(stateIndex + 1)];
}

export async function seedHierarchy(pool: Pool, options: SeedHierarchyOptions = {}): Promise<SeedHierarchyResult> {
  const log = options.log ?? ((m: string) => console.log(m));
  const nodes = loadSeedNodes(resolveHierarchyFile(options.hierarchyFile), resolveStatewideFile(options.statewideFile));
  // the file lists parents before children
  if (options.telanganaDemo ?? process.env.PLATFORM_SEED_TS_DEMO === "true") nodes.push(...readNodes(resolveTelanganaDemoFile()));
  const idByCode = new Map(nodes.map((n) => [n.code, n.node_id]));

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const node of nodes) {
      const parentId = node.parent_code === null ? null : idByCode.get(node.parent_code);
      if (parentId === undefined) {
        throw new Error(`hierarchy node ${node.node_id}: parent_code ${node.parent_code} not in the seed`);
      }
      const withheld = node.coords_withheld === true;
      let result;
      try {
        result = await client.query(
          `INSERT INTO platform.hierarchy_node
             (node_id, code, level, name_en, name_te, parent_id, path, cctns_ps_cd, latitude, longitude, active)
           VALUES ($1, $2, $3, $4, $5, $6, $7::ltree, $8, $9, $10, true)
           ON CONFLICT (node_id) DO UPDATE SET name_en = EXCLUDED.name_en, name_te = EXCLUDED.name_te,
             cctns_ps_cd = EXCLUDED.cctns_ps_cd, latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude, active = true
           WHERE platform.hierarchy_node.path = EXCLUDED.path AND platform.hierarchy_node.level = EXCLUDED.level
           RETURNING node_id`,
          [
            node.node_id,
            node.code,
            node.level,
            node.name_en.normalize("NFC"),
            node.name_te.normalize("NFC"),
            parentId,
            node.path,
            node.cctns_ps_cd,
            withheld ? null : node.latitude,
            withheld ? null : node.longitude,
          ],
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`hierarchy node ${node.node_id}: ${message}`);
      }
      if (!result.rowCount) {
        throw new Error(`hierarchy node ${node.node_id} moved; moving nodes needs an operator data-repair migration`);
      }
    }
    const deactivated = await client.query(
      `UPDATE platform.hierarchy_node SET active = false WHERE active AND NOT (node_id = ANY($1::text[]))`,
      [nodes.map((n) => n.node_id)],
    );
    await client.query("COMMIT");
    const result = { upserted: nodes.length, deactivated: deactivated.rowCount ?? 0 };
    log(`[SEED] hierarchy: ${result.upserted} nodes upserted, ${result.deactivated} deactivated`);
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
