/**
 * Compiled migration runner for production Docker images (Forensic API).
 * Order (LLD FR-001 D-1, FR-012 §2, FR-015 WP-6): app migrations/*.sql, then
 * packages/api-core/src/migrations/shared/*.sql, then aiSignoffMigrations("forensic") (keys "ai-signoff/<file>"),
 * then migrations-grants/grants.sql on every run (idempotent, not recorded).
 *
 * App files keep the legacy "first run on existing DB" tolerance: if the DB already had tables
 * before this run, an app migration that fails is assumed to be already applied, logged and
 * recorded. Shared and ai-signoff files never get that tolerance: each runs in its own transaction
 * with its `_migrations` row, and a failure stops the runner (and the container start).
 *
 * Connects with FORENSIC_MIGRATOR_DATABASE_URL when set, else FORENSIC_DATABASE_URL, else DATABASE_URL (CAV-B05, env A-8).
 * Usage: node dist/migrate-runner.js
 */
import path from "path";
import { runMigrations, SHARED_MIGRATIONS_DIR } from "@puda/api-core";
import { aiSignoffMigrations, aiSignoffMigrationTransform, AI_SIGNOFF_MIGRATIONS_DIR, AI_SIGNOFF_MIGRATION_PREFIX, migratorDatabaseUrl } from "@puda/ai-signoff";

async function main(): Promise<void> {
  // The migrate job runs as the migrator login; ./db reads FORENSIC_DATABASE_URL, so point it there first.
  if (process.env.FORENSIC_MIGRATOR_DATABASE_URL) process.env.FORENSIC_DATABASE_URL = migratorDatabaseUrl("FORENSIC");
  const { pool } = await import("./db");
  console.log("[MIGRATE] Starting Forensic API migrations...");
  try {
    const { applied, skipped } = await runMigrations({
      pool,
      log: (m) => console.log(`[MIGRATE] ${m}`),
      sources: [
        { dir: path.resolve(__dirname, "..", "migrations"), prefix: "", transactional: false, tolerateExistingDb: true },
        { dir: SHARED_MIGRATIONS_DIR, prefix: "shared/", transactional: true, tolerateExistingDb: false },
        { dir: AI_SIGNOFF_MIGRATIONS_DIR, files: aiSignoffMigrations("forensic"), prefix: AI_SIGNOFF_MIGRATION_PREFIX, transactional: true, tolerateExistingDb: false, transform: aiSignoffMigrationTransform("forensic") },
      ],
      alwaysApply: [path.resolve(__dirname, "..", "migrations-grants", "grants.sql")],
    });
    console.log(
      `[MIGRATE] Done. Processed ${applied.length + skipped.length} migration(s)${skipped.length ? `, ${skipped.length} skipped (existing DB)` : ""}.`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[MIGRATE] Fatal error:", err);
  process.exit(1);
});
