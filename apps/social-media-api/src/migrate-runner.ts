/**
 * Compiled migration runner for production Docker images (Social Media API).
 * Applies migrations/*.sql, then packages/api-core/src/migrations/shared/*.sql — LLD FR-001 D-1.
 *
 * App files keep the legacy "first run on existing DB" tolerance: if the DB already had tables
 * before this run, an app migration that fails is assumed to be already applied, logged and
 * recorded. Shared files never get that tolerance: each runs in its own transaction with its
 * `_migrations` row, and a failure stops the runner (and the container start).
 *
 * Usage: node dist/migrate-runner.js
 */
import path from "path";
import { runMigrations, SHARED_MIGRATIONS_DIR } from "@puda/api-core";
import { pool } from "./db";

console.log("[MIGRATE] Starting Social Media API migrations...");
runMigrations({
  pool,
  log: (m) => console.log(`[MIGRATE] ${m}`),
  sources: [
    { dir: path.resolve(__dirname, "..", "migrations"), prefix: "", transactional: false, tolerateExistingDb: true },
    { dir: SHARED_MIGRATIONS_DIR, prefix: "shared/", transactional: true, tolerateExistingDb: false },
  ],
})
  .then(({ applied, skipped }) =>
    console.log(
      `[MIGRATE] Done. Processed ${applied.length + skipped.length} migration(s)${skipped.length ? `, ${skipped.length} skipped (existing DB)` : ""}.`,
    ))
  .catch((err) => { console.error("[MIGRATE] Fatal error:", err); process.exit(1); })
  .finally(() => pool.end());
