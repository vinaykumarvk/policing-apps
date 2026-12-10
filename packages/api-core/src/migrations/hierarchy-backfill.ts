/**
 * organization_unit.hierarchy_path backfill (LLD FR-008 §10.2; CAV-B04 / FR-012-legacy §6 step 3). DATA REPAIR.
 *
 * Run by the api-core migration driver in dev mode (each domain app's package.json "migrate", manifest
 * `dev.hierarchyBackfill`) after every migration source, including the ai-signoff files. It deliberately does NOT run
 * in deployed mode (the Docker CMD): running it against a deployed database is an operator action, after the operator
 * has reviewed deploy/hierarchy/org-unit-map.csv (O-3).
 *
 * - CSV contract: header `app,unit_key,node_code`; app ∈ dopams|forensic|social-media; unit_key = organization_unit.code
 *   (dopams, forensic) or the unit_id uuid text (social-media, which has no code column); node_code = a `code` in
 *   apps/cctns-simulator/data/ap-hierarchy.json or apps/platform-api/seed/ap-statewide-units.json.
 * - Every row is resolved BEFORE anything is written: an unknown node_code (or a malformed row) throws, so the migrate
 *   run exits non-zero and no row is updated.
 * - One transaction; the UPDATE touches only hierarchy_path and only when it differs (idempotent: a second run updates 0).
 */
import { readFileSync } from "fs";
import path from "path";
import type { Pool } from "pg";

export type BackfillApp = "dopams" | "forensic" | "social-media";

/** Repo root — same depth from src/migrations and dist/migrations. */
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
export const DEFAULT_ORG_UNIT_MAP = path.join(REPO_ROOT, "deploy", "hierarchy", "org-unit-map.csv");
export const DEFAULT_HIERARCHY_FILES = [
  path.join(REPO_ROOT, "apps", "cctns-simulator", "data", "ap-hierarchy.json"),
  path.join(REPO_ROOT, "apps", "platform-api", "seed", "ap-statewide-units.json"),
];

const NODE_PATH_RE = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APPS: readonly BackfillApp[] = ["dopams", "forensic", "social-media"];

export interface HierarchyBackfillOptions {
  csvPath?: string;
  hierarchyFiles?: string[];
  log?: (m: string) => void;
}

export interface HierarchyBackfillResult {
  updated: number;
  unchanged: number;
  unmapped: string[];
}

export interface OrgUnitMapRow {
  app: BackfillApp;
  unitKey: string;
  nodeCode: string;
}

/** Parses the map file; throws on a wrong header or a malformed row (never silently skips data). */
export function readOrgUnitMap(csvPath: string): OrgUnitMapRow[] {
  const lines = readFileSync(csvPath, "utf8").split("\n").map((l) => l.replace(/\r$/, ""));
  if (lines[0] !== "app,unit_key,node_code") {
    throw new Error(`[BACKFILL] ${csvPath}: header must be app,unit_key,node_code`);
  }
  const rows: OrgUnitMapRow[] = [];
  lines.slice(1).forEach((line, i) => {
    if (line.trim() === "") return;
    const cells = line.split(",");
    if (cells.length !== 3 || cells.some((c) => c.trim() === "")) {
      throw new Error(`[BACKFILL] ${csvPath}:${i + 2}: expected 3 non-empty cells`);
    }
    const [app, unitKey, nodeCode] = cells.map((c) => c.trim());
    if (!(APPS as readonly string[]).includes(app)) {
      throw new Error(`[BACKFILL] ${csvPath}:${i + 2}: unknown app ${app}`);
    }
    rows.push({ app: app as BackfillApp, unitKey, nodeCode });
  });
  return rows;
}

/** node code → path from the hierarchy master files (the same files platform-api seeds from). */
export function loadNodePaths(files: readonly string[]): Map<string, string> {
  const paths = new Map<string, string>();
  for (const file of files) {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: number; nodes?: Array<{ code?: unknown; path?: unknown }> };
    if (parsed.version !== 1 || !Array.isArray(parsed.nodes)) {
      throw new Error(`[BACKFILL] ${file}: expected {version:1, nodes:[…]}`);
    }
    for (const node of parsed.nodes) {
      if (typeof node.code === "string" && typeof node.path === "string" && NODE_PATH_RE.test(node.path)) {
        paths.set(node.code, node.path);
      }
    }
  }
  return paths;
}

export async function applyHierarchyBackfill(
  pool: Pool,
  app: BackfillApp,
  options: HierarchyBackfillOptions = {},
): Promise<HierarchyBackfillResult> {
  const log = options.log ?? ((m: string) => console.log(m));
  const csvPath = options.csvPath ?? DEFAULT_ORG_UNIT_MAP;
  const rows = readOrgUnitMap(csvPath).filter((r) => r.app === app);
  const nodePaths = loadNodePaths(options.hierarchyFiles ?? DEFAULT_HIERARCHY_FILES);
  const keyColumn = app === "social-media" ? "unit_id" : "code";

  // Resolve everything first: any unknown node code / malformed key aborts before a single write.
  const resolved = rows.map((row) => {
    const nodePath = nodePaths.get(row.nodeCode);
    if (!nodePath) throw new Error(`[BACKFILL] ${app}: unknown node_code ${row.nodeCode} (unit ${row.unitKey})`);
    if (app === "social-media" && !UUID_RE.test(row.unitKey)) {
      throw new Error(`[BACKFILL] ${app}: unit_key ${row.unitKey} is not a unit_id uuid`);
    }
    return { unitKey: row.unitKey, nodePath };
  });

  const sql =
    app === "social-media"
      ? `UPDATE organization_unit SET hierarchy_path = $2::ltree WHERE unit_id = $1::uuid AND hierarchy_path IS DISTINCT FROM $2::ltree`
      : `UPDATE organization_unit SET hierarchy_path = $2::ltree WHERE code = $1 AND hierarchy_path IS DISTINCT FROM $2::ltree`;

  let updated = 0;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const row of resolved) {
      const result = await client.query(sql, [row.unitKey, row.nodePath]);
      updated += result.rowCount ?? 0;
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  const unmappedRows = await pool.query<{ k: string }>(
    `SELECT ${keyColumn}::text AS k FROM organization_unit WHERE hierarchy_path IS NULL ORDER BY ${keyColumn}::text`,
  );
  const unmapped = unmappedRows.rows.map((r) => r.k);
  const unchanged = resolved.length - updated;
  log(`[BACKFILL] ${app}: ${updated} updated, ${unchanged} unchanged; unmapped units: ${unmapped.join(", ") || "(none)"}`);
  return { updated, unchanged, unmapped };
}
