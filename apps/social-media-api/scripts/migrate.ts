/**
 * Migration runner for Social Media API (development / test).
 * Applies migrations/*.sql, then packages/api-core/src/migrations/shared/*.sql (keys "shared/<file>",
 * one transaction per shared file, strict) — LLD FR-001 D-1.
 * Run: npx tsx scripts/migrate.ts
 */
import path from "path";
import { runMigrations, SHARED_MIGRATIONS_DIR } from "@puda/api-core";
import { pool } from "../src/db";

console.log("[MIGRATE] Starting Social Media API migrations...");
runMigrations({
  pool,
  log: (m) => console.log(`[MIGRATE] ${m}`),
  sources: [
    { dir: path.resolve(__dirname, "..", "migrations"), prefix: "", transactional: false, tolerateExistingDb: false },
    { dir: SHARED_MIGRATIONS_DIR, prefix: "shared/", transactional: true, tolerateExistingDb: false },
  ],
})
  .then(({ applied }) => console.log(`[MIGRATE] Done. Applied ${applied.length} new migration(s).`))
  .catch((err) => { console.error("[MIGRATE] Fatal error:", err); process.exit(1); })
  .finally(() => pool.end());
