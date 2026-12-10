/**
 * case-fir migrations as data (ADR-006 D-P4-2; Phase 3 D-P3-4), run by the api-core entry point:
 *   image: node packages/api-core/dist/migrations/cli.js apps/case-fir-api/dist/migration-manifest.js
 *   dev:   npm --workspace apps/case-fir-api run migrate
 * Order:
 *   1. migrations/*.sql in file order, one transaction per file with its ledger row (strict). A file whose body is
 *      the marker line `-- @outbox-ddl <schema>` is replaced by outboxDdl(<schema>) from @puda/api-core (the single
 *      event_outbox / event_consumed definition, D-P4-1).
 *   2. migrations-grants/grants.sql on EVERY run (idempotent runtime grants, guarded: a fresh database where only the
 *      service's own login exists needs none).
 * Ledger: case_fir.schema_migrations. Connects with CCTNS_MIGRATOR_DATABASE_URL when set, else CCTNS_DATABASE_URL
 * (the migration then runs as the runtime login); a database that is still starting is waited for. Logs never contain
 * the URL.
 */
import path from "node:path";
import { outboxDdl, type MigrationManifest } from "@puda/api-core";
import { createCaseFirPool } from "./db";

/** apps/case-fir-api — same depth from src/ (tsx) and dist/ (compiled). */
const APP_ROOT = path.resolve(__dirname, "..");
export const CASE_FIR_MIGRATIONS_DIR = path.join(APP_ROOT, "migrations");
export const CASE_FIR_GRANTS_FILE = path.join(APP_ROOT, "migrations-grants", "grants.sql");

const OUTBOX_MARKER = /^[ \t]*--[ \t]*@outbox-ddl[ \t]+([a-z_][a-z0-9_]*)[ \t]*$/m;

/** Expands the outbox marker of a migration file into outboxDdl(<schema>); other files are returned unchanged. */
export function expandOutboxMarker(_file: string, sql: string): string {
  const m = OUTBOX_MARKER.exec(sql);
  return m ? sql.replace(OUTBOX_MARKER, outboxDdl(m[1])) : sql;
}

export const migrationManifest: MigrationManifest = {
  name: "case-fir",
  summary: "applied",
  database: {
    envPrefix: "CCTNS",
    whenUnset: "fail",
    waitForDatabase: true,
    pool: (url) => createCaseFirPool(url as string),
  },
  ledger: {
    table: "case_fir.schema_migrations",
    create: [
      "CREATE SCHEMA IF NOT EXISTS case_fir",
      "CREATE TABLE IF NOT EXISTS case_fir.schema_migrations (filename varchar(255) PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    ],
  },
  sources: [
    { dir: CASE_FIR_MIGRATIONS_DIR, match: /^\d{3}_.*\.sql$/, prefix: "", transactional: true, tolerateExistingDb: false, transform: expandOutboxMarker },
  ],
  alwaysApply: [CASE_FIR_GRANTS_FILE],
};

export default migrationManifest;
