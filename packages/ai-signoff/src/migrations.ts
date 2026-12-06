/**
 * Gate migrations shipped by @puda/ai-signoff (LLD FR-012 §2 "Migration list helper", §3.2; A-4).
 *
 *   001_ai_signoff.sql        byte copy of docs/spec/ap-kavach/data-model/schema-ai-signoff.sql
 *   002_ai_signoff_links.sql  byte copy of docs/spec/ap-kavach/data-model/schema-ai-signoff-links.sql (legacy gate,
 *                             domain apps only; FR-012-legacy §6 step 5 — shipped in P12 together with every §5 wrapper)
 *   003_runtime_grants.sql    group role ai_signoff_runtime + column-limited grants (CAV-B05)
 *   004_signoff_rate_limit.sql shared sign-off rate-limit counters (PPB-002 / AM-PPB002, domain apps only; kavach keeps
 *                             its counters in kavach.rate_limit_counter)
 *
 * kavach: [001, 003]. dopams / forensic / social-media: [001, 002, 003, 004]. 002 holds a common section plus one section
 * per database; aiSignoffMigrationSql(app) keeps the common section and the app's own section (the same split
 * data-model/verify.sh applies), so the shipped file stays a byte copy of the data-model artefact.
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
  dopams: ["001_ai_signoff.sql", "002_ai_signoff_links.sql", "003_runtime_grants.sql", "004_signoff_rate_limit.sql"],
  forensic: ["001_ai_signoff.sql", "002_ai_signoff_links.sql", "003_runtime_grants.sql", "004_signoff_rate_limit.sql"],
  "social-media": ["001_ai_signoff.sql", "002_ai_signoff_links.sql", "003_runtime_grants.sql", "004_signoff_rate_limit.sql"],
};

/** Section markers of 002_ai_signoff_links.sql (one per database after the common section). */
const LINK_SECTIONS: Record<Exclude<AppId, "kavach">, string> = {
  dopams: "═ dopams",
  forensic: "═ forensic",
  "social-media": "═ social_media",
};
const LINK_SECTION_ORDER = ["═ common", "═ dopams", "═ forensic", "═ social_media"] as const;

/**
 * The SQL of one gate migration as applied to `app`'s database. 002 → its header + common section + the app's own
 * section (verify.sh `section` semantics: a section runs from its marker line to the next marker line); every other
 * file is returned unchanged.
 */
export function aiSignoffMigrationSql(app: AppId, filePath: string, sql: string): string {
  if (path.basename(filePath) !== "002_ai_signoff_links.sql") return sql;
  if (app === "kavach") throw new Error("aiSignoffMigrationSql: 002 is not applied to the kavach database");
  const lines = sql.split("\n");
  const markerAt = (m: string) => lines.findIndex((l) => l.includes(m));
  const idx = LINK_SECTION_ORDER.map(markerAt);
  if (idx.some((i) => i < 0) || idx.some((v, k) => k > 0 && v <= idx[k - 1])) {
    throw new Error("aiSignoffMigrationSql: 002 section markers missing or out of order");
  }
  const own = LINK_SECTION_ORDER.indexOf(LINK_SECTIONS[app] as (typeof LINK_SECTION_ORDER)[number]);
  const common = lines.slice(0, idx[1]);
  const section = lines.slice(idx[own], own + 1 < idx.length ? idx[own + 1] : lines.length);
  return [...common, ...section].join("\n");
}

/** Per-file SQL transform for the app runners (runMigrations source `transform`). */
export function aiSignoffMigrationTransform(app: AppId): (filePath: string, sql: string) => string {
  return (filePath, sql) => aiSignoffMigrationSql(app, filePath, sql);
}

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
