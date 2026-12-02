/**
 * Gate migrations shipped by @puda/ai-signoff (LLD FR-012 §2 "Migration list helper", §3.2; A-4).
 *
 *   001_ai_signoff.sql      byte copy of docs/spec/ap-kavach/data-model/schema-ai-signoff.sql
 *   003_runtime_grants.sql  group role ai_signoff_runtime + column-limited grants (CAV-B05)
 *
 * Phase P02 ships 001 and 003 for every app. 002_ai_signoff_links.sql (legacy gate, domain apps only) is added
 * in phase P12 (FR-012-legacy §6 step 5); the kavach list stays [001, 003].
 *
 * The app runners apply these after their own and the shared migrations, one transaction per file, under the
 * `_migrations` key `ai-signoff/<file>`.
 */
import path from "path";

export type AppId = "kavach" | "dopams" | "forensic" | "social-media";

export const APP_IDS: readonly AppId[] = ["kavach", "dopams", "forensic", "social-media"];

/** packages/ai-signoff/migrations — same depth from src/ (tsx) and dist/ (compiled). */
export const AI_SIGNOFF_MIGRATIONS_DIR = path.resolve(__dirname, "..", "migrations");

/** `_migrations` key prefix for the gate files. */
export const AI_SIGNOFF_MIGRATION_PREFIX = "ai-signoff/" as const;

const FILES_BY_APP: Record<AppId, readonly string[]> = {
  kavach: ["001_ai_signoff.sql", "003_runtime_grants.sql"],
  dopams: ["001_ai_signoff.sql", "003_runtime_grants.sql"],
  forensic: ["001_ai_signoff.sql", "003_runtime_grants.sql"],
  "social-media": ["001_ai_signoff.sql", "003_runtime_grants.sql"],
};

/** Absolute paths of the gate migrations for `app`, in apply order. */
export function aiSignoffMigrations(app: AppId): string[] {
  const files = FILES_BY_APP[app];
  if (!files) throw new Error(`aiSignoffMigrations: unknown app '${String(app)}'`);
  return files.map((f) => path.join(AI_SIGNOFF_MIGRATIONS_DIR, f));
}

/**
 * Connection string for a migrate job (LLD FR-015 WP-6 "Runners", env amendment A-8):
 * `<PREFIX>_MIGRATOR_DATABASE_URL` when set, else `<PREFIX>_DATABASE_URL`, else `DATABASE_URL`.
 */
export function migratorDatabaseUrl(prefix: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`${prefix}_MIGRATOR_DATABASE_URL`] || env[`${prefix}_DATABASE_URL`] || env.DATABASE_URL || undefined;
}
