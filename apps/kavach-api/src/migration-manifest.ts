/**
 * kavach DB migrations as data (LLD FR-004 §4.8; phased plan P09 "migrations"; DATA_MODEL §13; TH-DB-READY kavach rule;
 * ADR-006 Phase 3 D-P3-4), run by the api-core entry point:
 *   image: node packages/api-core/dist/migrations/cli.js apps/kavach-api/dist/src/migration-manifest.js
 *   dev:   npm --workspace apps/kavach-api run migrate
 * Order:
 *   1. packages/api-core shared migrations — ALLOW-LIST only: 002_connector_dead_letter, 010_nl_assistant,
 *      011_prediction_log_route (key shared/<file>). Every other shared file is logged as skipped-by-allow-list on every
 *      run (001_config_governance references the domain apps' user_account; 005_idempotency_cache is a domain-app
 *      table) — never a silent skip.
 *   2. apps/kavach-api/migrations/001_kavach_schema.sql (byte copy of data-model/schema-kavach.sql)
 *   3. packages/ai-signoff aiSignoffMigrations("kavach") = 001 + 003 (key ai-signoff/<file>)
 *   4. apps/kavach-api/migrations/0NN_*.sql with NN >= 002, sorted (002_post_signoff.sql = schema-kavach-post-signoff.sql)
 *   5. migrations-grants/grants.sql on EVERY run (schema-roles.sql "gate runtime" + "kavach runtime"; idempotent,
 *      not recorded) — CAV-B05.
 * Each file runs in its own transaction with its _migrations insert (FR-001 D-1 strictness); a key already recorded
 * is skipped (idempotent re-run).
 * Connects with KAVACH_MIGRATOR_DATABASE_URL when set, else KAVACH_DATABASE_URL, else DATABASE_URL — in every deployed
 * environment the migration owner (kavach_migrator); runtime containers get the DML-only logins. A database that is
 * still starting is waited for, up to 90 s; any other error fails. Logs never contain the URL.
 */
import path from "node:path";
import type { MigrationManifest } from "@puda/api-core";
import { aiSignoffMigrations, AI_SIGNOFF_MIGRATION_PREFIX, AI_SIGNOFF_MIGRATIONS_DIR } from "@puda/ai-signoff";
import { createKavachPool } from "./db";

/** Shared migrations the kavach DB applies (TH-DB-READY: "the kavach DB applies only its shared allow-list"). */
export const KAVACH_SHARED_ALLOW_LIST: readonly string[] = [
  "002_connector_dead_letter.sql",
  "010_nl_assistant.sql",
  "011_prediction_log_route.sql",
];

/** apps/kavach-api — from src/ (tsx) and from dist/src/ (compiled, tsconfig rootDir "."). */
const APP_ROOT = __dirname.split(path.sep).includes("dist") ? path.resolve(__dirname, "..", "..") : path.resolve(__dirname, "..");
export const KAVACH_MIGRATIONS_DIR = path.join(APP_ROOT, "migrations");
export const KAVACH_GRANTS_FILE = path.join(APP_ROOT, "migrations-grants", "grants.sql");

export const migrationManifest: MigrationManifest = {
  name: "kavach",
  summary: "applied",
  database: {
    envPrefix: "KAVACH",
    whenUnset: "fail",
    waitForDatabase: true,
    pool: (url) => createKavachPool(url as string),
  },
  sources: [
    { shared: true, allowList: KAVACH_SHARED_ALLOW_LIST, transactional: true, tolerateExistingDb: false },
    { dir: KAVACH_MIGRATIONS_DIR, files: ["001_kavach_schema.sql"], prefix: "", transactional: true, tolerateExistingDb: false },
    {
      dir: AI_SIGNOFF_MIGRATIONS_DIR,
      files: aiSignoffMigrations("kavach"),
      prefix: AI_SIGNOFF_MIGRATION_PREFIX,
      transactional: true,
      tolerateExistingDb: false,
    },
    // 0NN_*.sql with NN >= 002
    { dir: KAVACH_MIGRATIONS_DIR, match: /^(?!00[01]_)\d{3}_.*\.sql$/, prefix: "", transactional: true, tolerateExistingDb: false },
  ],
  alwaysApply: [KAVACH_GRANTS_FILE],
};

export default migrationManifest;
