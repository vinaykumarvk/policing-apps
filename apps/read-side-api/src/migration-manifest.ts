/**
 * read-side migrations as data (ADR-006 D-P5-4; same driver as case-fir and the entity registry), run by the api-core
 * entry point:
 *   image: node packages/api-core/dist/migrations/cli.js apps/read-side-api/dist/migration-manifest.js
 *   dev:   npm --workspace apps/read-side-api run migrate
 * Order:
 *   1. migrations/*.sql in file order, one transaction per file with its ledger row (strict). A file whose body is
 *      the marker line `-- @outbox-ddl <schema>` is replaced by outboxDdl(<schema>) from @puda/api-core.
 *   2. migrations-grants/grants.sql on EVERY run (idempotent runtime grants, guarded).
 * Ledger: read_side.schema_migrations. Connects with READSIDE_MIGRATOR_DATABASE_URL when set, else
 * READSIDE_DATABASE_URL; a database that is still starting is waited for. Logs never contain the URL.
 */
import path from "node:path";
import { outboxDdl, type MigrationManifest } from "@puda/api-core";
import { createReadSidePool } from "./db";

/** apps/read-side-api — same depth from src/ (tsx) and dist/ (compiled). */
const APP_ROOT = path.resolve(__dirname, "..");
export const READSIDE_MIGRATIONS_DIR = path.join(APP_ROOT, "migrations");
export const READSIDE_GRANTS_FILE = path.join(APP_ROOT, "migrations-grants", "grants.sql");

const OUTBOX_MARKER = /^[ \t]*--[ \t]*@outbox-ddl[ \t]+([a-z_][a-z0-9_]*)[ \t]*$/m;

/** Expands the outbox marker of a migration file into outboxDdl(<schema>); other files are returned unchanged. */
export function expandOutboxMarker(_file: string, sql: string): string {
  const m = OUTBOX_MARKER.exec(sql);
  return m ? sql.replace(OUTBOX_MARKER, outboxDdl(m[1])) : sql;
}

export const migrationManifest: MigrationManifest = {
  name: "read-side",
  summary: "applied",
  database: {
    envPrefix: "READSIDE",
    whenUnset: "fail",
    waitForDatabase: true,
    pool: (url) => createReadSidePool(url as string),
  },
  ledger: {
    table: "read_side.schema_migrations",
    create: [
      "CREATE SCHEMA IF NOT EXISTS read_side",
      "CREATE TABLE IF NOT EXISTS read_side.schema_migrations (filename varchar(255) PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    ],
  },
  sources: [
    { dir: READSIDE_MIGRATIONS_DIR, match: /^\d{3}_.*\.sql$/, prefix: "", transactional: true, tolerateExistingDb: false, transform: expandOutboxMarker },
  ],
  alwaysApply: [READSIDE_GRANTS_FILE],
};

export default migrationManifest;
