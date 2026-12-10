/**
 * Shared migration runner (LLD FR-001 D-1, Part A1; ADR-006 Phase 3 D-P3-4 — the only migration driver).
 *
 * Applies each source in order, every source sorted by filename unless it lists its files explicitly. Files are
 * tracked in the ledger (default `_migrations`) under `prefix + filename` (e.g. `shared/005_idempotency_cache.sql`)
 * so shared keys cannot clash with app keys and are never re-run (AC-001-4).
 *
 * - transactional sources: BEGIN; file; INSERT ledger; COMMIT — a failure rolls the whole file back, leaves it
 *   unrecorded and stops the runner (no tolerance, ever).
 * - non-transactional sources (domain app files, unchanged legacy behaviour): pool.query(file) then the insert. With
 *   `tolerateExistingDb` on a DB that already had tables before this run, a failing file is logged, recorded and
 *   skipped (deployed runner only).
 * - allow-listed sources apply only the named files of their directory; every other file is logged as
 *   skipped-by-allow-list on every run (never a silent skip), and an allow-list naming a missing file is an error.
 * - always-apply files run after all sources on every run, one transaction each, not recorded.
 *
 * Every source is resolved (directory listing, allow-list, explicit files) before the database is touched.
 *
 * This module (and the rest of src/migrations) imports nothing but node built-ins and pg types: platform-api compiles
 * it into its own dist without the rest of api-core.
 */
import { promises as fs } from "fs";
import path from "path";
import type { Pool } from "pg";

/** packages/api-core/src/migrations/shared — same depth from src/migrations and dist/migrations. */
export const SHARED_MIGRATIONS_DIR = path.resolve(__dirname, "..", "..", "src", "migrations", "shared");

export interface MigrationSource {
  dir: string;
  /** explicit ordered list of .sql files (absolute, or relative to `dir`); when set, `dir` is not listed */
  files?: string[];
  /** only these file names of `dir` are applied (in filename order); the rest are logged as skipped-by-allow-list */
  allowList?: readonly string[];
  /** file-name filter when `dir` is listed (default: every *.sql) */
  match?: RegExp;
  /** "" for the app folder, "shared/" for SHARED_MIGRATIONS_DIR */
  prefix: "" | `${string}/`;
  /** true: BEGIN; file; INSERT ledger; COMMIT */
  transactional: boolean;
  /** legacy deployed behaviour; only ever true for a domain app's own folder */
  tolerateExistingDb: boolean;
  /** optional per-file SQL transform (e.g. @puda/ai-signoff 002: common + the app's own section) */
  transform?: (filePath: string, sql: string) => string;
}

/** Ledger table. Default: public `_migrations (filename VARCHAR(255) PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW())`. */
export interface MigrationLedger {
  /** table name, optionally schema-qualified (e.g. "platform.schema_migrations") */
  table: string;
  /** idempotent DDL creating the table (and its schema), run in order on every run */
  create: string[];
}

export const DEFAULT_LEDGER: MigrationLedger = {
  table: "_migrations",
  create: [
    `
    CREATE TABLE IF NOT EXISTS _migrations (
      filename VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ DEFAULT NOW()
    )
  `,
  ],
};

export interface RunMigrationsOptions {
  pool: Pool;
  sources: MigrationSource[];
  log: (m: string) => void;
  /** idempotent .sql files run after all sources on every run, one transaction each, not recorded */
  alwaysApply?: string[];
  /** ledger table (default DEFAULT_LEDGER) */
  ledger?: MigrationLedger;
}

export interface RunMigrationsResult {
  applied: string[];
  skipped: string[];
  /** keys of files excluded by a source allow-list (the same on every run) */
  skippedByAllowList: string[];
}

const TABLE_RE = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

interface ResolvedSource {
  source: MigrationSource;
  paths: string[];
  skippedByAllowList: string[];
}

async function resolveSource(source: MigrationSource): Promise<ResolvedSource> {
  if (source.files) {
    const paths = source.files.map((f) => (path.isAbsolute(f) ? f : path.join(source.dir, f)));
    for (const p of paths) {
      if (!(await exists(p))) throw new Error(`${source.prefix}${path.basename(p)} missing`);
    }
    return { source, paths, skippedByAllowList: [] };
  }
  const match = source.match ?? /\.sql$/;
  const listed = (await fs.readdir(source.dir)).filter((f) => f.endsWith(".sql") && match.test(f)).sort();
  if (!source.allowList) return { source, paths: listed.map((f) => path.join(source.dir, f)), skippedByAllowList: [] };
  const allow = source.allowList;
  const missing = allow.filter((f) => !listed.includes(f));
  if (missing.length > 0) throw new Error(`allow-list names missing files: ${missing.join(", ")}`);
  return {
    source,
    paths: listed.filter((f) => allow.includes(f)).map((f) => path.join(source.dir, f)),
    skippedByAllowList: listed.filter((f) => !allow.includes(f)).map((f) => source.prefix + f),
  };
}

export async function runMigrations(opts: RunMigrationsOptions): Promise<RunMigrationsResult> {
  const { pool, sources, log, alwaysApply = [], ledger = DEFAULT_LEDGER } = opts;
  if (!TABLE_RE.test(ledger.table)) throw new Error(`invalid ledger table name: ${ledger.table}`);
  const table = ledger.table;

  const resolved: ResolvedSource[] = [];
  for (const source of sources) resolved.push(await resolveSource(source));
  const skippedByAllowList = resolved.flatMap((r) => r.skippedByAllowList);
  for (const key of skippedByAllowList) log(`Skipped (allow-list): ${key} — not applied to this database (allow-list)`);

  for (const ddl of ledger.create) await pool.query(ddl);

  const appliedRows = await pool.query<{ filename: string }>(`SELECT filename FROM ${table}`);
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

  for (const { source, paths } of resolved) {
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
          await client.query(`INSERT INTO ${table} (filename) VALUES ($1)`, [key]);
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
            await pool.query(`INSERT INTO ${table} (filename) VALUES ($1)`, [key]);
            appliedSet.add(key);
            skipped.push(key);
            continue;
          }
          throw new Error(`${key}: ${messageOf(err)}`);
        }
        await pool.query(`INSERT INTO ${table} (filename) VALUES ($1)`, [key]);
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

  return { applied, skipped, skippedByAllowList };
}
