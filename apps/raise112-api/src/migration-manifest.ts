// raise112 migrations, run by the api-core driver as RAISE112_MIGRATOR_DATABASE_URL, else RAISE112_DATABASE_URL.
import path from "node:path";
import type { MigrationManifest } from "@puda/api-core";
import { createRaisePool } from "./db";

const APP_ROOT = path.resolve(__dirname, "..");

export const migrationManifest: MigrationManifest = {
  name: "raise112",
  summary: "applied",
  database: { envPrefix: "RAISE112", whenUnset: "fail", waitForDatabase: true, pool: (url) => createRaisePool(url as string) },
  ledger: {
    table: "raise112.schema_migrations",
    create: [
      "CREATE SCHEMA IF NOT EXISTS raise112",
      "CREATE TABLE IF NOT EXISTS raise112.schema_migrations (filename varchar(255) PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    ],
  },
  sources: [{ dir: path.join(APP_ROOT, "migrations"), match: /^\d{3}_.*\.sql$/, prefix: "", transactional: true, tolerateExistingDb: false }],
  alwaysApply: [path.join(APP_ROOT, "migrations-grants", "grants.sql")],
};

export default migrationManifest;
