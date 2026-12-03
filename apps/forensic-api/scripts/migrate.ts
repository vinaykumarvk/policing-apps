/**
 * Migration runner for Forensic API (development / test).
 * Order (LLD FR-001 D-1, FR-012 §2, FR-015 WP-6):
 *   1. migrations/*.sql                                   (app; keys "<file>")
 *   2. packages/api-core/src/migrations/shared/*.sql      (keys "shared/<file>", one transaction per file, strict)
 *   3. aiSignoffMigrations("forensic") from @puda/ai-signoff  (keys "ai-signoff/<file>", one transaction per file, strict)
 *   4. migrations-grants/grants.sql on EVERY run (idempotent runtime grants, not recorded)
 *   5. applyHierarchyBackfill("forensic") — organization_unit.hierarchy_path from deploy/hierarchy/org-unit-map.csv
 *      (LLD FR-008 §10.2, DATA REPAIR, column-only, idempotent; an unknown node_code aborts with a non-zero exit).
 *      Development / test runner only: the deployed src/migrate-runner.ts does NOT run it — on a deployed database the
 *      backfill is an operator action after the operator has reviewed the map file (FR-008 O-3).
 * Connects with FORENSIC_MIGRATOR_DATABASE_URL when set, else FORENSIC_DATABASE_URL, else DATABASE_URL (CAV-B05, env A-8).
 * Run: npx tsx scripts/migrate.ts
 */
import path from "path";
import { applyHierarchyBackfill, runMigrations, SHARED_MIGRATIONS_DIR } from "@puda/api-core";
import { aiSignoffMigrations, aiSignoffMigrationTransform, AI_SIGNOFF_MIGRATIONS_DIR, AI_SIGNOFF_MIGRATION_PREFIX, migratorDatabaseUrl } from "@puda/ai-signoff";

async function main(): Promise<void> {
  // The migrate job runs as the migrator login; ../src/db reads FORENSIC_DATABASE_URL, so point it there first.
  if (process.env.FORENSIC_MIGRATOR_DATABASE_URL) process.env.FORENSIC_DATABASE_URL = migratorDatabaseUrl("FORENSIC");
  const { pool } = await import("../src/db");
  console.log("[MIGRATE] Starting Forensic API migrations...");
  try {
    const { applied } = await runMigrations({
      pool,
      log: (m) => console.log(`[MIGRATE] ${m}`),
      sources: [
        { dir: path.resolve(__dirname, "..", "migrations"), prefix: "", transactional: false, tolerateExistingDb: false },
        { dir: SHARED_MIGRATIONS_DIR, prefix: "shared/", transactional: true, tolerateExistingDb: false },
        { dir: AI_SIGNOFF_MIGRATIONS_DIR, files: aiSignoffMigrations("forensic"), prefix: AI_SIGNOFF_MIGRATION_PREFIX, transactional: true, tolerateExistingDb: false, transform: aiSignoffMigrationTransform("forensic") },
      ],
      alwaysApply: [path.resolve(__dirname, "..", "migrations-grants", "grants.sql")],
    });
    // After every migration source (app, shared, ai-signoff) — FR-012-legacy §6 step 3 / CAV-B04.
    await applyHierarchyBackfill(pool, "forensic", { log: (m) => console.log(m) });
    console.log(`[MIGRATE] Done. Applied ${applied.length} new migration(s).`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[MIGRATE] Fatal error:", err);
  process.exit(1);
});
