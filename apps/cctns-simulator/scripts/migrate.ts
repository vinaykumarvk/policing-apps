/**
 * Migration runner (LLD FR-002 §3.1; same algorithm as FR-001 D-1): migrations/*.sql in filename order, each in its
 * own transaction, recorded in _migrations; then migrations-grants/grants.sql (schema-roles.sql section
 * "cctns_sim runtime", idempotent) on every run, as the P02 runners do.
 *   CCTNS_SIM_MIGRATOR_DATABASE_URL=... npm --workspace apps/cctns-simulator run migrate
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { resolveSslConfig } from "../src/db";

const ROOT = path.resolve(__dirname, "..");
export const MIGRATIONS_DIR = path.join(ROOT, "migrations");
export const GRANTS_FILE = path.join(ROOT, "migrations-grants", "grants.sql");

export async function runMigrations(url: string, log: (s: string) => void = console.log): Promise<number> {
  const client = new pg.Client({ connectionString: url, ssl: resolveSslConfig(url) });
  // 001 issues REVOKE … FROM PUBLIC on pg_catalog objects; as a non-owner that is a NOTICE/WARNING, not an error.
  client.on("notice", () => undefined);
  await client.connect();
  let applied = 0;
  try {
    await client.query("CREATE TABLE IF NOT EXISTS _migrations (filename varchar(255) PRIMARY KEY, applied_at timestamptz DEFAULT now())");
    const done = new Set((await client.query("SELECT filename FROM _migrations")).rows.map((r) => r.filename as string));
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = readFileSync(path.join(MIGRATIONS_DIR, f), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO _migrations (filename) VALUES ($1)", [f]);
        await client.query("COMMIT");
        applied++;
        log(`[MIGRATE] Applied: ${f}`);
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error(`[MIGRATE] FAILED ${f}: ${(e as Error).message}`);
      }
    }
    log(`[MIGRATE] Applied ${applied} new migration(s)`);
    try {
      await client.query("BEGIN");
      await client.query(readFileSync(GRANTS_FILE, "utf8"));
      await client.query("COMMIT");
      log("[MIGRATE] Re-applied: grants.sql");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw new Error(`[MIGRATE] FAILED grants.sql: ${(e as Error).message}`);
    }
  } finally {
    await client.end();
  }
  return applied;
}

if (require.main === module) {
  const url = process.env.CCTNS_SIM_MIGRATOR_DATABASE_URL;
  if (!url) {
    console.error("FATAL: CCTNS_SIM_MIGRATOR_DATABASE_URL must be set");
    process.exit(1);
  }
  runMigrations(url)
    .then(() => console.log("[MIGRATE] Done."))
    .catch((e) => {
      console.error((e as Error).message);
      process.exit(1);
    });
}
