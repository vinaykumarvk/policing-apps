/**
 * Hierarchy reference loader (LLD FR-011 §3.3, D-4; DATA_MODEL F-018).
 *   npx tsx apps/kavach-api/scripts/load-hierarchy-ref.ts --file apps/cctns-simulator/data/ap-hierarchy.json
 * Reads nodes[] of the FR-002 hierarchy file; every node must carry path, level, code, name_en and name_te — any missing
 * value → exit 1 and nothing is written. One transaction, upsert into kavach.hierarchy_node_ref (ps_cd = cctns_ps_cd
 * for POLICE_STATION nodes; source = 'ap-hierarchy.json sha256:<hex>'). Nodes absent from the file are kept and printed.
 * Database: KAVACH_WORKER_DATABASE_URL, else KAVACH_DATABASE_URL (kavach_worker holds SELECT/INSERT/UPDATE on the table).
 * Run after load-station-scope.ts (FR-007 demo start command) and in test setup.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { createKavachPool } from "../src/db";
import { loadHierarchyRef } from "../src/geo/area";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--file");
  const file = i >= 0 ? argv[i + 1] : undefined;
  if (!file) {
    console.error("usage: load-hierarchy-ref.ts --file <ap-hierarchy.json>");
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
    const r = await loadHierarchyRef(pool, text);
    console.log(JSON.stringify({ upserted: r.upserted, absent_from_file: r.absentFromFile, source: r.source }));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`load-hierarchy-ref failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
