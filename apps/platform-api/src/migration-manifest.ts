/**
 * platform-api migrations as data (ADR-006 Phase 3 D-P3-4), run by the api-core entry point:
 *   image: node dist/packages/api-core/src/migrations/cli.js dist/apps/platform-api/src/migration-manifest.js
 *   dev:   npm --workspace apps/platform-api run migrate
 * (platform-api does not depend on the @puda/api-core package: tsconfig.json compiles packages/api-core/src/migrations
 * into its own dist, which needs nothing but node built-ins.)
 *
 * 1. src/migrations/*.sql in filename order, each once, one transaction per file, ledger platform.schema_migrations.
 * 2. post-migrate (every run, idempotent, one transaction each): seedHierarchy (LLD FR-008 §4), syncAppRegistry (§6.4).
 * 3. bootstrap (entry point only): bootstrapAdmin (initial admin when the user table is empty), ensureAdminEntityRoles
 *    (ADR-006 D-P5-1 entity-registry / read-models roles of the bootstrap admin, idempotent), ensureDemoAdmin,
 *    ensureDemoScopedUsers (DEMO MODE ONLY, PLATFORM_DEMO_ADMIN_PASSWORD).
 * DATABASE_URL not set → "DATABASE_URL not set, skipping migrations" and exit 0. Any failure exits non-zero.
 */
import { join } from "node:path";
import { Pool } from "pg";
import type { MigrationManifest } from "../../../packages/api-core/src/migrations/manifest";
import { bootstrapAdmin, ensureAdminEntityRoles, ensureDemoAdmin, ensureDemoScopedUsers } from "./seed/admin-bootstrap";
import { syncAppRegistry } from "./seed/app-registry-sync";
import { seedHierarchy } from "./seed/hierarchy-seed";

/** Compiled layout: dist/apps/platform-api/src/migrations (copied by the Docker build); MIGRATIONS_DIR overrides. */
export const PLATFORM_MIGRATIONS_DIR = process.env.MIGRATIONS_DIR ?? join(__dirname, "migrations");

export const migrationManifest: MigrationManifest = {
  name: "platform-api",
  logPrefix: "migrate-runner: ",
  summary: "none",
  database: {
    whenUnset: "skip",
    pool: (url) => new Pool({ connectionString: url, max: 2 }),
  },
  ledger: {
    table: "platform.schema_migrations",
    create: [
      "CREATE SCHEMA IF NOT EXISTS platform",
      `
    CREATE TABLE IF NOT EXISTS platform.schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `,
    ],
  },
  sources: [{ dir: PLATFORM_MIGRATIONS_DIR, prefix: "", transactional: true, tolerateExistingDb: false }],
  postMigrate: [
    async ({ pool, log }) => {
      await seedHierarchy(pool, { log });
    },
    async ({ pool, log }) => {
      await syncAppRegistry(pool, { log });
    },
  ],
  bootstrap: [
    ({ pool }) => bootstrapAdmin(pool),
    // ADR-006 D-P5-1: entity-registry reviewer + viewer and read-models viewer for the bootstrap admin (idempotent).
    async ({ pool }) => {
      await ensureAdminEntityRoles(pool);
    },
    ({ pool }) => ensureDemoAdmin(pool),
    ({ pool }) => ensureDemoScopedUsers(pool),
  ],
};

export default migrationManifest;
