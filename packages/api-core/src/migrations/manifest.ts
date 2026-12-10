/**
 * Migration manifests (ADR-006 Phase 3 D-P3-4). A service declares WHAT it migrates as data — database URL resolution,
 * ledger, ordered sources with allow-lists, always-apply grants, dev-only steps, post-migrate and bootstrap hooks — and
 * runs the api-core entry point (src/migrations/cli.ts); this module is HOW: the one driver every API shares.
 *
 * Modes:
 *   deployed (Docker CMD, default)  source `tolerateExistingDb` honoured; no dev steps.
 *   dev      (package.json "migrate", --dev)  strict: no tolerance; dev steps (e.g. the hierarchy backfill) run last.
 *
 * Logs never contain a database URL (only the manifest's own messages, file keys and error messages).
 */
import type { Pool } from "pg";
import { applyHierarchyBackfill, type BackfillApp } from "./hierarchy-backfill";
import { runMigrations, SHARED_MIGRATIONS_DIR, type MigrationLedger, type MigrationSource } from "./runner";

/** A manifest source: a MigrationSource, or `shared: true` for packages/api-core/src/migrations/shared (key "shared/"). */
export type ManifestSource =
  | MigrationSource
  | (Omit<MigrationSource, "dir" | "prefix"> & { shared: true; dir?: undefined; prefix?: undefined });

export interface MigrationHookContext {
  pool: Pool;
  log: (m: string) => void;
  dev: boolean;
}
export type MigrationHook = (ctx: MigrationHookContext) => Promise<void> | void;

export interface MigrationDatabase {
  /**
   * URL resolution: `<P>_MIGRATOR_DATABASE_URL`, else `<P>_DATABASE_URL`, else `DATABASE_URL` (env amendment A-8).
   * Without a prefix only `DATABASE_URL` is read.
   */
  envPrefix?: string;
  /** no URL set: "fail" (exit non-zero), "skip" (log and exit 0) or "pool" (let `pool()` resolve its own default) */
  whenUnset: "fail" | "skip" | "pool";
  /** wait for a database that is still starting (refused / terminated / starting up / login not created yet) */
  waitForDatabase?: boolean;
  /** opens the migrate pool; `url` is undefined only with whenUnset "pool" */
  pool: (url: string | undefined) => Pool | Promise<Pool>;
}

export interface MigrationManifest {
  /** human name for the start line, e.g. "DOPAMS API" */
  name: string;
  /** prefix of every log line (default "[MIGRATE] ") */
  logPrefix?: string;
  /** final line: "processed" → "Done. Processed N migration(s)[, k skipped (existing DB)].", "applied" → "Done. Applied N new migration(s).", "none" → no line */
  summary?: "processed" | "applied" | "none";
  database: MigrationDatabase;
  ledger?: MigrationLedger;
  sources: ManifestSource[];
  alwaysApply?: string[];
  /** steps that run only in dev mode, after every source and always-apply file */
  dev?: { hierarchyBackfill?: BackfillApp };
  /** hooks run after the migrations on every run (part of the migration, e.g. idempotent seeds) */
  postMigrate?: MigrationHook[];
  /** hooks run only by the entry point (not by runMigrationManifest unless asked), e.g. an admin bootstrap */
  bootstrap?: MigrationHook[];
}

export interface RunManifestOptions {
  log?: (m: string) => void;
  /** dev mode: strict sources (no existing-DB tolerance) and the manifest's dev steps */
  dev?: boolean;
  /** also run the manifest's bootstrap hooks (the entry point does) */
  bootstrap?: boolean;
}

export interface RunManifestResult {
  applied: string[];
  skipped: string[];
  skippedByAllowList: string[];
}

export function manifestSources(manifest: MigrationManifest, dev: boolean): MigrationSource[] {
  return manifest.sources.map((s) => {
    const { shared, ...rest } = s as MigrationSource & { shared?: boolean };
    const base: MigrationSource = shared ? { ...rest, dir: SHARED_MIGRATIONS_DIR, prefix: "shared/" } : rest;
    return { ...base, tolerateExistingDb: dev ? false : base.tolerateExistingDb };
  });
}

/** Applies a manifest to an open pool (the driver behind the entry point; tests call it directly). */
export async function runMigrationManifest(
  pool: Pool,
  manifest: MigrationManifest,
  options: RunManifestOptions = {},
): Promise<RunManifestResult> {
  const prefix = manifest.logPrefix ?? "[MIGRATE] ";
  const log = options.log ?? ((m: string) => console.log(`${prefix}${m}`));
  const dev = options.dev ?? false;
  const result = await runMigrations({
    pool,
    log,
    sources: manifestSources(manifest, dev),
    alwaysApply: manifest.alwaysApply,
    ledger: manifest.ledger,
  });
  const ctx: MigrationHookContext = { pool, log, dev };
  if (dev && manifest.dev?.hierarchyBackfill) {
    // After every migration source (FR-012-legacy §6 step 3 / CAV-B04); dev / test only — on a deployed database the
    // backfill is an operator action after the operator has reviewed the map file (FR-008 O-3).
    await applyHierarchyBackfill(pool, manifest.dev.hierarchyBackfill, { log: (m) => console.log(m) });
  }
  for (const hook of manifest.postMigrate ?? []) await hook(ctx);
  if (options.bootstrap) for (const hook of manifest.bootstrap ?? []) await hook(ctx);
  return result;
}

/** `<P>_MIGRATOR_DATABASE_URL`, else `<P>_DATABASE_URL`, else `DATABASE_URL` (DATABASE_URL only without a prefix). */
export function resolveMigratorUrl(envPrefix: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!envPrefix) return env.DATABASE_URL || undefined;
  return env[`${envPrefix}_MIGRATOR_DATABASE_URL`] || env[`${envPrefix}_DATABASE_URL`] || env.DATABASE_URL || undefined;
}

export const MIGRATE_WAIT_MS = 90_000;
const STARTING_CODES = new Set(["57P03", "28P01", "28000", "3D000", "ECONNREFUSED", "ECONNRESET", "EPIPE"]);

/** A database that is still starting (container just created, init phase restarting, login / database not created yet). */
export function isDatabaseStarting(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return STARTING_CODES.has(String(e.code)) || /Connection terminated|starting up|shutting down/i.test(String(e.message));
}

/** Probes until two good probes 1 s apart (past an image's init-phase restart); any other error, or the deadline, throws. */
export async function waitForDatabase(
  openPool: () => Pool | Promise<Pool>,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? MIGRATE_WAIT_MS);
  const interval = options.intervalMs ?? 1000;
  let stable = 0;
  for (;;) {
    const probe = await openPool();
    try {
      await probe.query("SELECT 1");
      stable += 1;
      if (stable >= 2) return;
    } catch (err) {
      stable = 0;
      if (!isDatabaseStarting(err) || Date.now() > deadline) throw err;
    } finally {
      await probe.end().catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

/**
 * The entry point's job: resolve the URL, (wait for the database,) open the pool, apply the manifest with its bootstrap
 * hooks, close the pool. Returns false when the manifest says to skip (no URL set). Errors propagate.
 */
export async function migrateFromManifest(
  manifest: MigrationManifest,
  options: { dev?: boolean; env?: NodeJS.ProcessEnv; out?: (line: string) => void } = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  const out = options.out ?? ((line: string) => console.log(line));
  const prefix = manifest.logPrefix ?? "[MIGRATE] ";
  const db = manifest.database;
  const url = resolveMigratorUrl(db.envPrefix, env);
  if (!url) {
    const names = db.envPrefix ? `${db.envPrefix}_MIGRATOR_DATABASE_URL or ${db.envPrefix}_DATABASE_URL` : "DATABASE_URL";
    if (db.whenUnset === "skip") {
      out(`${prefix}${names} not set, skipping migrations`);
      return false;
    }
    if (db.whenUnset === "fail") throw new Error(`FATAL: ${names} must be set`);
  }
  if (manifest.summary !== "none") out(`${prefix}Starting ${manifest.name} migrations...`);
  if (db.waitForDatabase && url) await waitForDatabase(() => db.pool(url));
  const pool = await db.pool(url);
  try {
    const { applied, skipped } = await runMigrationManifest(pool, manifest, {
      dev: options.dev,
      bootstrap: true,
      log: (m) => out(`${prefix}${m}`),
    });
    if (manifest.summary === "applied") out(`${prefix}Done. Applied ${applied.length} new migration(s).`);
    else if (manifest.summary !== "none") {
      out(
        `${prefix}Done. Processed ${applied.length + skipped.length} migration(s)${skipped.length ? `, ${skipped.length} skipped (existing DB)` : ""}.`,
      );
    }
  } finally {
    await pool.end();
  }
  return true;
}
