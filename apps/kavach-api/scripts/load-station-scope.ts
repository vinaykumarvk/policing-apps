/**
 * Station → hierarchy path loader (LLD FR-009 §6.2, D-9.2; DATA_MODEL F-018).
 *   npx tsx apps/kavach-api/scripts/load-station-scope.ts --file apps/cctns-simulator/data/ap-hierarchy.json
 * Reads the D-S3 hierarchy file; for every POLICE_STATION node: ps_cd = cctns_ps_cd, node_path = path, district_path =
 * path of the ancestor with level DISTRICT found by walking parent_code (not by path depth). One transaction, upsert
 * (idempotent). Stations absent from the file are NOT deleted (historical events keep resolving) — they are printed.
 * Fails (exit 1, nothing written) if any station has no DISTRICT ancestor or lacks cctns_ps_cd / path.
 * Database: KAVACH_WORKER_DATABASE_URL, else KAVACH_DATABASE_URL (runtime login; kavach_worker holds SELECT/INSERT/UPDATE).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import { createKavachPool } from "../src/db";

interface HierNode {
  code: string;
  level: string;
  path: string;
  parent_code: string | null;
  cctns_ps_cd?: string | null;
}

export interface StationScopeRow {
  ps_cd: string;
  node_path: string;
  district_path: string;
}

const LTREE_RE = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;

/** Pure part: rows from the hierarchy file text; throws listing every defective station. */
export function stationScopeRows(fileText: string): { rows: StationScopeRow[]; sha256: string } {
  const sha256 = createHash("sha256").update(fileText).digest("hex");
  const doc = JSON.parse(fileText) as { nodes?: HierNode[] };
  if (!Array.isArray(doc.nodes)) throw new Error("hierarchy file has no nodes[]");
  const byCode = new Map(doc.nodes.map((n) => [n.code, n]));
  const rows: StationScopeRow[] = [];
  const problems: string[] = [];
  for (const n of doc.nodes) {
    if (n.level !== "POLICE_STATION") continue;
    if (!n.cctns_ps_cd || !n.path || !LTREE_RE.test(n.path)) {
      problems.push(`${n.code}: missing cctns_ps_cd or path`);
      continue;
    }
    let p: HierNode | undefined = n.parent_code ? byCode.get(n.parent_code) : undefined;
    const seen = new Set<string>();
    while (p && p.level !== "DISTRICT" && !seen.has(p.code)) {
      seen.add(p.code);
      p = p.parent_code ? byCode.get(p.parent_code) : undefined;
    }
    if (!p || p.level !== "DISTRICT") {
      problems.push(`${n.cctns_ps_cd}: no DISTRICT ancestor`);
      continue;
    }
    if (!(n.path === p.path || n.path.startsWith(`${p.path}.`))) {
      problems.push(`${n.cctns_ps_cd}: path is not inside its district ${p.path}`);
      continue;
    }
    rows.push({ ps_cd: n.cctns_ps_cd, node_path: n.path, district_path: p.path });
  }
  if (problems.length > 0) throw new Error(`hierarchy file rejected (${problems.length} station(s)): ${problems.slice(0, 10).join("; ")}`);
  if (rows.length === 0) throw new Error("hierarchy file has no POLICE_STATION nodes");
  return { rows, sha256 };
}

export async function loadStationScope(
  pool: Pick<Pool, "connect">,
  fileText: string,
  fileName = "ap-hierarchy.json",
): Promise<{ upserted: number; absentFromFile: string[]; source: string }> {
  const { rows, sha256 } = stationScopeRows(fileText);
  const source = `${fileName} sha256:${sha256}`;
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(
      `INSERT INTO kavach.station_scope (ps_cd, node_path, district_path, source)
       SELECT u.ps_cd, u.node_path::ltree, u.district_path::ltree, $4
         FROM unnest($1::text[], $2::text[], $3::text[]) AS u(ps_cd, node_path, district_path)
       ON CONFLICT (ps_cd) DO UPDATE SET node_path = EXCLUDED.node_path, district_path = EXCLUDED.district_path,
                                         source = EXCLUDED.source, loaded_at = now()`,
      [rows.map((r) => r.ps_cd), rows.map((r) => r.node_path), rows.map((r) => r.district_path), source],
    );
    const absent = await c.query("SELECT ps_cd FROM kavach.station_scope WHERE NOT (ps_cd = ANY($1::text[])) ORDER BY ps_cd", [rows.map((r) => r.ps_cd)]);
    await c.query("COMMIT");
    return { upserted: rows.length, absentFromFile: absent.rows.map((r) => r.ps_cd as string), source };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--file");
  const file = i >= 0 ? argv[i + 1] : undefined;
  if (!file) {
    console.error("usage: load-station-scope.ts --file <ap-hierarchy.json>");
    process.exit(2);
  }
  const url = process.env.KAVACH_WORKER_DATABASE_URL || process.env.KAVACH_DATABASE_URL;
  if (!url) {
    console.error("FATAL: KAVACH_WORKER_DATABASE_URL or KAVACH_DATABASE_URL must be set");
    process.exit(1);
  }
  const text = readFileSync(path.resolve(file), "utf8");
  const pool = createKavachPool(url);
  try {
    const r = await loadStationScope(pool, text, path.basename(file));
    console.log(JSON.stringify({ upserted: r.upserted, absent_from_file: r.absentFromFile, source: r.source }));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`[load-station-scope] FAILED ${(e as Error).message}`);
    process.exit(1);
  });
}
