/**
 * Forensic API migrations as data (ADR-006 Phase 3 D-P3-4), run by the api-core entry point:
 *   image: node packages/api-core/dist/migrations/cli.js apps/forensic-api/dist/migration-manifest.js
 *   dev:   npm --workspace apps/forensic-api run migrate   (--dev: strict, then the hierarchy backfill)
 * Order (LLD FR-001 D-1, FR-012 §2, FR-015 WP-6):
 *   1. migrations/*.sql                                 (keys "<file>"; deployed: legacy "first run on existing DB" tolerance)
 *   2. packages/api-core/src/migrations/shared/*.sql    (keys "shared/<file>", one transaction per file, strict)
 *   3. aiSignoffMigrations("forensic") from @puda/ai-signoff (keys "ai-signoff/<file>", one transaction per file, strict)
 *   4. migrations-grants/grants.sql on EVERY run (idempotent runtime grants, not recorded)
 *   5. dev only: applyHierarchyBackfill("forensic") (LLD FR-008 §10.2; on a deployed database an operator action, O-3)
 * Connects with FORENSIC_MIGRATOR_DATABASE_URL when set, else FORENSIC_DATABASE_URL, else DATABASE_URL (CAV-B05, env A-8).
 */
import path from "path";
import { outboxDdl, type MigrationManifest } from "@puda/api-core";
import { aiSignoffMigrations, aiSignoffMigrationTransform, AI_SIGNOFF_MIGRATIONS_DIR, AI_SIGNOFF_MIGRATION_PREFIX } from "@puda/ai-signoff";

/** apps/forensic-api — same depth from src/ (tsx) and dist/ (compiled). */
const APP_ROOT = path.resolve(__dirname, "..");

const OUTBOX_MARKER = /^[ \t]*--[ \t]*@outbox-ddl[ \t]+([a-z_][a-z0-9_]*)[ \t]*$/m;

/**
 * ADR-006 D-P4-1: a migration file carrying the marker line `-- @outbox-ddl <schema>` gets outboxDdl(<schema>) from
 * @puda/api-core in its place (the single event_outbox / event_consumed definition); other files are unchanged.
 */
export function expandOutboxMarker(_file: string, sql: string): string {
  const m = OUTBOX_MARKER.exec(sql);
  return m ? sql.replace(OUTBOX_MARKER, outboxDdl(m[1])) : sql;
}

export const migrationManifest: MigrationManifest = {
  name: "Forensic API",
  summary: "processed",
  database: {
    envPrefix: "FORENSIC",
    whenUnset: "pool",
    // The migrate job runs as the migrator login; ./db reads FORENSIC_DATABASE_URL, so point it there first.
    pool: async () => {
      if (process.env.FORENSIC_MIGRATOR_DATABASE_URL) process.env.FORENSIC_DATABASE_URL = process.env.FORENSIC_MIGRATOR_DATABASE_URL;
      return (await import("./db")).pool;
    },
  },
  sources: [
    { dir: path.join(APP_ROOT, "migrations"), prefix: "", transactional: false, tolerateExistingDb: true, transform: expandOutboxMarker },
    { shared: true, transactional: true, tolerateExistingDb: false },
    {
      dir: AI_SIGNOFF_MIGRATIONS_DIR,
      files: aiSignoffMigrations("forensic"),
      prefix: AI_SIGNOFF_MIGRATION_PREFIX,
      transactional: true,
      tolerateExistingDb: false,
      transform: aiSignoffMigrationTransform("forensic"),
    },
  ],
  alwaysApply: [path.join(APP_ROOT, "migrations-grants", "grants.sql")],
  dev: { hierarchyBackfill: "forensic" },
};

export default migrationManifest;
