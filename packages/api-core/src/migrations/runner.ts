/**
 * Shared migration runner (LLD FR-001 D-1, Part A1).
 *
 * Applies each source in order (app folder first, then packages/api-core/src/migrations/shared),
 * every source sorted by filename. Files are tracked in `_migrations` under `prefix + filename`
 * (e.g. `shared/005_idempotency_cache.sql`) so shared keys cannot clash with app keys and are
 * never re-run (AC-001-4).
 *
 * - transactional sources: BEGIN; file; INSERT _migrations; COMMIT — a failure rolls the whole
 *   file back, leaves it unrecorded and stops the runner (no tolerance, ever).
 * - non-transactional sources (app files, unchanged legacy behaviour): pool.query(file) then the
 *   insert. With `tolerateExistingDb` on a DB that already had tables before this run, a failing
 *   file is logged, recorded and skipped (production runner only).
 */
import { promises as fs } from "fs";
import path from "path";
import type { Pool } from "pg";

/** packages/api-core/src/migrations/shared — same depth from src/migrations and dist/migrations. */
export const SHARED_MIGRATIONS_DIR = path.resolve(__dirname, "..", "..", "src", "migrations", "shared");

export interface MigrationSource {
  dir: string;
  /** explicit ordered list of absolute .sql paths; when set, `dir` is not read */
  files?: string[];
  /** "" for the app folder, "shared/" for SHARED_MIGRATIONS_DIR */
  prefix: "" | `${string}/`;
  /** true: BEGIN; file; INSERT _migrations; COMMIT */
  transactional: boolean;
  /** legacy prod behaviour; only ever true for the app source in src/migrate-runner.ts */
  tolerateExistingDb: boolean;
  /** optional per-file SQL transform (e.g. @puda/ai-signoff 002: common + the app's own section) */
  transform?: (filePath: string, sql: string) => string;
}

export interface RunMigrationsOptions {
  pool: Pool;
  sources: MigrationSource[];
  log: (m: string) => void;
  /** idempotent .sql files run after all sources on every run, one transaction each, not recorded */
  alwaysApply?: string[];
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runMigrations(opts: RunMigrationsOptions): Promise<{ applied: string[]; skipped: string[] }> {
  const { pool, sources, log, alwaysApply = [] } = opts;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      filename VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  const appliedRows = await pool.query<{ filename: string }>(`SELECT filename FROM _migrations`);
  const appliedSet = new Set(appliedRows.rows.map((r) => r.filename));

  // Computed once, before any file runs.
  const tables = await pool.query<{ n: number }>(`
    SELECT count(*)::int AS n FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
      AND table_name != '_migrations'
  `);
  const existingDb = (tables.rows[0]?.n ?? 0) > 0;

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const source of sources) {
    const paths = source.files
      ? source.files
      : (await fs.readdir(source.dir)).filter((f) => f.endsWith(".sql")).sort().map((f) => path.join(source.dir, f));
    for (const filePath of paths) {
      const file = path.basename(filePath);
      const key = source.prefix + file;
      if (appliedSet.has(key)) continue;
      const raw = await fs.readFile(filePath, "utf-8");
      const sql = source.transform ? source.transform(filePath, raw) : raw;

      if (source.transactional) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(sql);
          await client.query(`INSERT INTO _migrations (filename) VALUES ($1)`, [key]);
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => undefined);
          client.release();
          throw new Error(`${key}: ${messageOf(err)}`);
        }
        client.release();
      } else {
        try {
          await pool.query(sql);
        } catch (err) {
          if (source.tolerateExistingDb && existingDb) {
            log(`Skipped (existing DB): ${key} — ${messageOf(err)}`);
            await pool.query("ROLLBACK").catch(() => undefined);
            await pool.query(`INSERT INTO _migrations (filename) VALUES ($1)`, [key]);
            appliedSet.add(key);
            skipped.push(key);
            continue;
          }
          throw new Error(`${key}: ${messageOf(err)}`);
        }
        await pool.query(`INSERT INTO _migrations (filename) VALUES ($1)`, [key]);
      }

      appliedSet.add(key);
      applied.push(key);
      log(`Applied: ${key}`);
    }
  }

  for (const filePath of alwaysApply) {
    const sql = await fs.readFile(filePath, "utf-8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      throw new Error(`${path.basename(filePath)} (always-apply): ${messageOf(err)}`);
    }
    client.release();
    log(`Re-applied: ${path.basename(filePath)}`);
  }

  return { applied, skipped };
}
