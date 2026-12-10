/**
 * DOPAMS API migrations as data (ADR-006 Phase 3 D-P3-4), run by the api-core entry point:
 *   image: node packages/api-core/dist/migrations/cli.js apps/dopams-api/dist/migration-manifest.js
 *   dev:   npm --workspace apps/dopams-api run migrate   (--dev: strict, then the hierarchy backfill)
 * Order (LLD FR-001 D-1, FR-012 §2, FR-015 WP-6):
 *   1. migrations/*.sql                                 (keys "<file>"; deployed: legacy "first run on existing DB" tolerance)
 *   2. packages/api-core/src/migrations/shared/*.sql    (keys "shared/<file>", one transaction per file, strict)
 *   3. aiSignoffMigrations("dopams") from @puda/ai-signoff (keys "ai-signoff/<file>", one transaction per file, strict)
 *   4. migrations-grants/grants.sql on EVERY run (idempotent runtime grants, not recorded)
 *   5. dev only: applyHierarchyBackfill("dopams") (LLD FR-008 §10.2; on a deployed database an operator action, O-3)
 * Connects with DOPAMS_MIGRATOR_DATABASE_URL when set, else DOPAMS_DATABASE_URL, else DATABASE_URL (CAV-B05, env A-8).
 */
import path from "path";
import type { MigrationManifest } from "@puda/api-core";
import { aiSignoffMigrations, aiSignoffMigrationTransform, AI_SIGNOFF_MIGRATIONS_DIR, AI_SIGNOFF_MIGRATION_PREFIX } from "@puda/ai-signoff";

/** apps/dopams-api — same depth from src/ (tsx) and dist/ (compiled). */
const APP_ROOT = path.resolve(__dirname, "..");

export const migrationManifest: MigrationManifest = {
  name: "DOPAMS API",
  summary: "processed",
  database: {
    envPrefix: "DOPAMS",
    whenUnset: "pool",
    // The migrate job runs as the migrator login; ./db reads DOPAMS_DATABASE_URL, so point it there first.
    pool: async () => {
      if (process.env.DOPAMS_MIGRATOR_DATABASE_URL) process.env.DOPAMS_DATABASE_URL = process.env.DOPAMS_MIGRATOR_DATABASE_URL;
      return (await import("./db")).pool;
    },
  },
  sources: [
    { dir: path.join(APP_ROOT, "migrations"), prefix: "", transactional: false, tolerateExistingDb: true },
    { shared: true, transactional: true, tolerateExistingDb: false },
    {
      dir: AI_SIGNOFF_MIGRATIONS_DIR,
      files: aiSignoffMigrations("dopams"),
      prefix: AI_SIGNOFF_MIGRATION_PREFIX,
      transactional: true,
      tolerateExistingDb: false,
      transform: aiSignoffMigrationTransform("dopams"),
    },
  ],
  alwaysApply: [path.join(APP_ROOT, "migrations-grants", "grants.sql")],
  dev: { hierarchyBackfill: "dopams" },
};

export default migrationManifest;
