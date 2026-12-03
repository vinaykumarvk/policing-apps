/**
 * kavach DB migrate job (LLD FR-004 §4.8; FR-015 WP-6 "Runners"; env amendment A-8).
 * Connects with KAVACH_MIGRATOR_DATABASE_URL when set, else KAVACH_DATABASE_URL, else DATABASE_URL — in every
 * deployed environment this is the migration owner (kavach_migrator); runtime containers get the DML-only logins.
 * Order and allow-list: src/migrate-runner.ts. Logs never contain the URL.
 * A database that is still starting (container just created: refused / terminated / "starting up" / login or
 * database not created yet by the init phase) is waited for, up to MIGRATE_WAIT_MS (90 s); any other error fails.
 * Run: npm --workspace apps/kavach-api run migrate
 */
import { migratorDatabaseUrl } from "@puda/ai-signoff";
import { createKavachPool } from "../src/db";
import { runKavachMigrations } from "../src/migrate-runner";

const MIGRATE_WAIT_MS = 90_000;
const STARTING_CODES = new Set(["57P03", "28P01", "28000", "3D000", "ECONNREFUSED", "ECONNRESET", "EPIPE"]);

function isStarting(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return STARTING_CODES.has(String(e.code)) || /Connection terminated|starting up|shutting down/i.test(String(e.message));
}

async function waitForDatabase(url: string): Promise<void> {
  const deadline = Date.now() + MIGRATE_WAIT_MS;
  let stable = 0;
  for (;;) {
    const probe = createKavachPool(url);
    try {
      await probe.query("SELECT 1");
      stable += 1;
      if (stable >= 2) return; // two good probes 1 s apart: past the image's init-phase restart
    } catch (err) {
      stable = 0;
      if (!isStarting(err) || Date.now() > deadline) throw err;
    } finally {
      await probe.end().catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function main(): Promise<void> {
  const url = migratorDatabaseUrl("KAVACH");
  if (!url) throw new Error("FATAL: KAVACH_MIGRATOR_DATABASE_URL or KAVACH_DATABASE_URL must be set");
  console.log("[MIGRATE] Starting kavach migrations...");
  await waitForDatabase(url);
  const pool = createKavachPool(url);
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
