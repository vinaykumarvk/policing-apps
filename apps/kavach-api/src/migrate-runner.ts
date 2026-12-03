// kavach DB migration order (LLD FR-004 §4.8; phased plan P09 "migrations"; DATA_MODEL §13; TH-DB-READY kavach rule):
//   1. packages/api-core shared migrations — ALLOW-LIST only: 002_connector_dead_letter, 010_nl_assistant,
//      011_prediction_log_route (key shared/<file>). Every other shared file is logged as skipped-by-allow-list on every
//      run (001_config_governance references the domain apps' user_account; 005_idempotency_cache is a domain-app
//      table) — never a silent skip.
//   2. apps/kavach-api/migrations/001_kavach_schema.sql (byte copy of data-model/schema-kavach.sql)
//   3. packages/ai-signoff aiSignoffMigrations("kavach") = 001 + 003 (key ai-signoff/<file>)
//   4. apps/kavach-api/migrations/0NN_*.sql with NN >= 002, sorted (002_post_signoff.sql = schema-kavach-post-signoff.sql)
//   5. migrations-grants/grants.sql on EVERY run (schema-roles.sql "gate runtime" + "kavach runtime"; idempotent,
//      not recorded) — CAV-B05.
// Each file runs in its own transaction with its _migrations insert (FR-001 D-1 strictness); a key already recorded
// is skipped (idempotent re-run).
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import { runMigrations, SHARED_MIGRATIONS_DIR } from "@puda/api-core";
import { aiSignoffMigrations, AI_SIGNOFF_MIGRATION_PREFIX, AI_SIGNOFF_MIGRATIONS_DIR } from "@puda/ai-signoff";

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
const SCHEMA_FILE = "001_kavach_schema.sql";

export interface KavachMigrateResult {
  applied: string[];
  skippedByAllowList: string[];
}

export async function runKavachMigrations(pool: Pool, log: (m: string) => void): Promise<KavachMigrateResult> {
  const shared = (await fs.readdir(SHARED_MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
  const allowed = shared.filter((f) => KAVACH_SHARED_ALLOW_LIST.includes(f));
  const skippedByAllowList = shared.filter((f) => !KAVACH_SHARED_ALLOW_LIST.includes(f)).map((f) => `shared/${f}`);
  for (const key of skippedByAllowList) log(`Skipped (allow-list): ${key} — not applied to the kavach DB (TH-DB-READY)`);
  const missing = KAVACH_SHARED_ALLOW_LIST.filter((f) => !shared.includes(f));
  if (missing.length > 0) throw new Error(`kavach shared allow-list names missing files: ${missing.join(", ")}`);

  const own = (await fs.readdir(KAVACH_MIGRATIONS_DIR)).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
  if (!own.includes(SCHEMA_FILE)) throw new Error(`${SCHEMA_FILE} missing`);
  const later = own.filter((f) => f !== SCHEMA_FILE && Number(f.slice(0, 3)) >= 2);

  const { applied } = await runMigrations({
    pool,
    log,
    sources: [
      {
        dir: SHARED_MIGRATIONS_DIR,
        files: allowed.map((f) => path.join(SHARED_MIGRATIONS_DIR, f)),
        prefix: "shared/",
        transactional: true,
        tolerateExistingDb: false,
      },
      {
        dir: KAVACH_MIGRATIONS_DIR,
        files: [path.join(KAVACH_MIGRATIONS_DIR, SCHEMA_FILE)],
        prefix: "",
        transactional: true,
        tolerateExistingDb: false,
      },
      {
        dir: AI_SIGNOFF_MIGRATIONS_DIR,
        files: aiSignoffMigrations("kavach"),
        prefix: AI_SIGNOFF_MIGRATION_PREFIX,
        transactional: true,
        tolerateExistingDb: false,
      },
      {
        dir: KAVACH_MIGRATIONS_DIR,
        files: later.map((f) => path.join(KAVACH_MIGRATIONS_DIR, f)),
        prefix: "",
        transactional: true,
        tolerateExistingDb: false,
      },
    ],
    alwaysApply: [KAVACH_GRANTS_FILE],
  });
  return { applied, skippedByAllowList };
}
