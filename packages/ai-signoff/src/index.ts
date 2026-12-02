/**
 * @puda/ai-signoff — universal AI sign-off gate (LLD FR-012).
 * Phase P02 ships the data layer only (migrations 001/003 and the migration list helper); the client,
 * route factory and eligibility helpers follow in P11.
 */
export {
  aiSignoffMigrations,
  migratorDatabaseUrl,
  AI_SIGNOFF_MIGRATIONS_DIR,
  AI_SIGNOFF_MIGRATION_PREFIX,
  APP_IDS,
} from "./migrations";
export type { AppId } from "./migrations";
