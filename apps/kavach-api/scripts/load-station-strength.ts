/**
 * Synthetic station-strength master (LLD FR-014 §3.3, D-6; CAV-003; BR-G1 — the figures are SYNTHETIC and stored with
 * is_synthetic = true; the UI labels them; a department roster feed is out of scope).
 *   npx tsx apps/kavach-api/scripts/load-station-strength.ts --file apps/cctns-simulator/data/ap-hierarchy.json
 * For every POLICE_STATION node with cctns_ps_cd: w = min(node.weight ?? 1.0, 2.5);
 *   MORNING / EVENING  beat_officers = round(4 + 4w), vehicles = 1 + (w >= 1 ? 1 : 0)
 *   NIGHT              beat_officers = round(3 + 3w), vehicles = 1 + (w >= 1.5 ? 1 : 0)
 * One transaction, upsert (idempotent); prints {stations, rows}; exit 1 (nothing written) if the file has no station.
 * Database: KAVACH_WORKER_DATABASE_URL, else KAVACH_DATABASE_URL (kavach_worker holds SELECT/INSERT/UPDATE on the table).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import { createKavachPool } from "../src/db";

export type StrengthShift = "MORNING" | "EVENING" | "NIGHT";
export interface StrengthRow {
  ps_cd: string;
  shift: StrengthShift;
  beat_officers: number;
  vehicles: number;
}

const PS_RE = /^[A-Za-z0-9_]{1,12}$/;

/** Pure part (TC-034): rows from the hierarchy file text. */
export function stationStrengthRows(fileText: string): { stations: number; rows: StrengthRow[] } {
  const doc = JSON.parse(fileText) as { nodes?: Array<{ level?: unknown; cctns_ps_cd?: unknown; weight?: unknown }> };
  if (!Array.isArray(doc.nodes)) throw new Error("hierarchy file has no nodes[]");
  const rows: StrengthRow[] = [];
  const seen = new Set<string>();
  for (const n of doc.nodes) {
    if (n?.level !== "POLICE_STATION" || typeof n.cctns_ps_cd !== "string" || !PS_RE.test(n.cctns_ps_cd) || seen.has(n.cctns_ps_cd)) continue;
    seen.add(n.cctns_ps_cd);
    const raw = typeof n.weight === "number" && Number.isFinite(n.weight) && n.weight >= 0 ? n.weight : 1.0;
    const w = Math.min(raw, 2.5);
    const day = { beat_officers: Math.round(4 + 4 * w), vehicles: 1 + (w >= 1 ? 1 : 0) };
    rows.push({ ps_cd: n.cctns_ps_cd, shift: "MORNING", ...day });
    rows.push({ ps_cd: n.cctns_ps_cd, shift: "EVENING", ...day });
    rows.push({ ps_cd: n.cctns_ps_cd, shift: "NIGHT", beat_officers: Math.round(3 + 3 * w), vehicles: 1 + (w >= 1.5 ? 1 : 0) });
  }
  if (seen.size === 0) throw new Error("hierarchy file has no POLICE_STATION nodes with cctns_ps_cd");
  return { stations: seen.size, rows };
}

export async function loadStationStrength(pool: Pick<Pool, "connect">, fileText: string): Promise<{ stations: number; rows: number }> {
  const { stations, rows } = stationStrengthRows(fileText);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(
      `INSERT INTO kavach.station_strength (ps_cd, shift, beat_officers, vehicles, is_synthetic)
       SELECT u.ps, u.sh, u.o, u.v, true FROM unnest($1::text[], $2::text[], $3::int[], $4::int[]) AS u(ps, sh, o, v)
       ON CONFLICT (ps_cd, shift) DO UPDATE SET beat_officers = EXCLUDED.beat_officers, vehicles = EXCLUDED.vehicles, is_synthetic = true`,
      [rows.map((r) => r.ps_cd), rows.map((r) => r.shift), rows.map((r) => r.beat_officers), rows.map((r) => r.vehicles)],
    );
    await c.query("COMMIT");
    return { stations, rows: rows.length };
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
    console.error("usage: load-station-strength.ts --file <ap-hierarchy.json>");
    process.exit(2);
  }
  const url = process.env.KAVACH_WORKER_DATABASE_URL || process.env.KAVACH_DATABASE_URL;
  if (!url) {
    console.error("FATAL: KAVACH_WORKER_DATABASE_URL or KAVACH_DATABASE_URL must be set");
    process.exit(1);
  }
  const pool = createKavachPool(url);
  try {
    console.log(JSON.stringify(await loadStationStrength(pool, readFileSync(path.resolve(file), "utf8"))));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`[load-station-strength] FAILED ${(e as Error).message}`);
    process.exit(1);
  });
}
