/**
 * kavach DB migrate job (LLD FR-004 §4.8; FR-015 WP-6 "Runners"; env amendment A-8).
 * Connects with KAVACH_MIGRATOR_DATABASE_URL when set, else KAVACH_DATABASE_URL, else DATABASE_URL — in every
 * deployed environment this is the migration owner (kavach_migrator); runtime containers get the DML-only logins.
 * Order and allow-list: src/migrate-runner.ts. Logs never contain the URL.
 * Run: npm --workspace apps/kavach-api run migrate
 */
import { migratorDatabaseUrl } from "@puda/ai-signoff";
import { createKavachPool } from "../src/db";
import { runKavachMigrations } from "../src/migrate-runner";

async function main(): Promise<void> {
  const url = migratorDatabaseUrl("KAVACH");
  if (!url) throw new Error("FATAL: KAVACH_MIGRATOR_DATABASE_URL or KAVACH_DATABASE_URL must be set");
  const pool = createKavachPool(url);
  console.log("[MIGRATE] Starting kavach migrations...");
  try {
    const { applied } = await runKavachMigrations(pool, (m) => console.log(`[MIGRATE] ${m}`));
    console.log(`[MIGRATE] Done. Applied ${applied.length} new migration(s).`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`[MIGRATE] FAILED ${(err as Error).message}`);
  process.exit(1);
});
