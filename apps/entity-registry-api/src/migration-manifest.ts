/**
 * entity-registry migrations as data (ADR-006 D-P5-3; same driver as case-fir, D-P4-2), run by the api-core entry point:
 *   image: node packages/api-core/dist/migrations/cli.js apps/entity-registry-api/dist/migration-manifest.js
 *   dev:   npm --workspace apps/entity-registry-api run migrate
 * Order:
 *   1. migrations/*.sql in file order, one transaction per file with its ledger row (strict). A file whose body is
 *      the marker line `-- @outbox-ddl <schema>` is replaced by outboxDdl(<schema>) from @puda/api-core.
 *   2. migrations-grants/grants.sql on EVERY run (idempotent runtime grants, guarded).
 * Ledger: entity_registry.schema_migrations. Connects with ENTITY_MIGRATOR_DATABASE_URL when set, else
 * ENTITY_DATABASE_URL; a database that is still starting is waited for. Logs never contain the URL.
 */
import path from "node:path";
import { outboxDdl, type MigrationManifest } from "@puda/api-core";
import { createRegistryPool } from "./db";

/** apps/entity-registry-api — same depth from src/ (tsx) and dist/ (compiled). */
const APP_ROOT = path.resolve(__dirname, "..");
export const ENTITY_MIGRATIONS_DIR = path.join(APP_ROOT, "migrations");
export const ENTITY_GRANTS_FILE = path.join(APP_ROOT, "migrations-grants", "grants.sql");

const OUTBOX_MARKER = /^[ \t]*--[ \t]*@outbox-ddl[ \t]+([a-z_][a-z0-9_]*)[ \t]*$/m;

/** Expands the outbox marker of a migration file into outboxDdl(<schema>); other files are returned unchanged. */
export function expandOutboxMarker(_file: string, sql: string): string {
  const m = OUTBOX_MARKER.exec(sql);
  return m ? sql.replace(OUTBOX_MARKER, outboxDdl(m[1])) : sql;
}

export const migrationManifest: MigrationManifest = {
  name: "entity-registry",
  summary: "applied",
  database: {
    envPrefix: "ENTITY",
    whenUnset: "fail",
    waitForDatabase: true,
    pool: (url) => createRegistryPool(url as string),
  },
  ledger: {
    table: "entity_registry.schema_migrations",
    create: [
      "CREATE SCHEMA IF NOT EXISTS entity_registry",
      "CREATE TABLE IF NOT EXISTS entity_registry.schema_migrations (filename varchar(255) PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    ],
  },
  sources: [
    { dir: ENTITY_MIGRATIONS_DIR, match: /^\d{3}_.*\.sql$/, prefix: "", transactional: true, tolerateExistingDb: false, transform: expandOutboxMarker },
  ],
  alwaysApply: [ENTITY_GRANTS_FILE],
};

export default migrationManifest;
