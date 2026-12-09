// FR-015 D-8 / AMB-21 startup guard: runs first in every policing service entry point and exits 1 (fail closed) on a
// security misconfiguration, before any port is opened. Messages name the variable only, never a value.
import { createHmac } from "node:crypto";
import { isDirectLoginEnabled } from "./direct-login";

/** FR-015 D-6 / ADR-K9: no session-style lifetime above 15 minutes. */
export const MAX_SESSION_SECONDS = 900;
export const DEFAULT_SESSION_DURATION = "15m";

/** `^\d+(s|m|h)?$` (bare number = seconds) → seconds; anything else → null. */
export function parseDurationSeconds(value: string): number | null {
  const m = /^(\d+)(s|m|h)?$/.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2] ?? "s";
  return unit === "h" ? n * 3600 : unit === "m" ? n * 60 : n;
}

export const FATAL_DIRECT_LOGIN = "FATAL: AUTH_DIRECT_LOGIN=true is only allowed when NODE_ENV is development or test";
export const FATAL_PLATFORM_LOGIN_URL = "FATAL: PLATFORM_LOGIN_URL is required";
export const FATAL_JWT_EXPIRES_IN = "FATAL: JWT_EXPIRES_IN exceeds 15 minutes";
export const FATAL_JWT_EXPIRES_IN_INVALID = "FATAL: JWT_EXPIRES_IN is invalid";
export const FATAL_DB_OWNER = "FATAL: database login owns objects or is superuser (CAV-B05)";

export interface StartupGuardOptions {
  appId: string;
  /** Domain apps redirect their Login to the platform, so production needs PLATFORM_LOGIN_URL. */
  requiresPlatformLoginUrl: boolean;
  /**
   * D-12 database-login check (production only). Pass a query function once the runtime URL points at the DML-only
   * login (FR-015 WP-6 / operator O-4, release R2); before that switch the runtime login still owns the schema.
   */
  dbQuery?: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** Pure part of the guard: the FATAL lines for this environment (empty = OK). */
export function securityConfigProblems(
  opts: Pick<StartupGuardOptions, "requiresPlatformLoginUrl">,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const problems: string[] = [];
  if (env.AUTH_DIRECT_LOGIN === "true" && !["development", "test"].includes(env.NODE_ENV ?? "")) {
    problems.push(FATAL_DIRECT_LOGIN);
  }
  if (env.NODE_ENV === "production" && opts.requiresPlatformLoginUrl && !(env.PLATFORM_LOGIN_URL ?? "").trim()) {
    problems.push(FATAL_PLATFORM_LOGIN_URL);
  }
  const seconds = parseDurationSeconds(env.JWT_EXPIRES_IN ?? DEFAULT_SESSION_DURATION);
  if (seconds === null || seconds <= 0) {
    problems.push(FATAL_JWT_EXPIRES_IN_INVALID);
  } else if (seconds > MAX_SESSION_SECONDS) {
    problems.push(FATAL_JWT_EXPIRES_IN);
  }
  return problems;
}

/** `[AUTH] jwt_secret_fp=<first 12 hex of HMAC-SHA256(JWT_SECRET, "kavach-jwt-fp")>` — compared across services at release. */
export function jwtSecretFingerprint(secret: string | undefined): string {
  if (!secret) return "unset";
  return createHmac("sha256", secret).update("kavach-jwt-fp").digest("hex").slice(0, 12);
}

const DB_OWNER_SQL = `SELECT r.rolsuper AS is_super,
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relowner = r.oid AND n.nspname NOT IN ('pg_catalog','information_schema') AND c.relkind IN ('r','p','v','m','S'))::int AS owned
FROM pg_roles r WHERE r.rolname = current_user`;

function fail(lines: string[]): never {
  for (const line of lines) console.error(line);
  process.exit(1);
}

/**
 * D-8: exits 1 with the FATAL line(s) when AUTH_DIRECT_LOGIN=true outside development/test, when PLATFORM_LOGIN_URL is
 * missing in production (domain apps), when JWT_EXPIRES_IN > 900 s, and — when dbQuery is supplied — when the
 * production DB login owns objects or is superuser. Logs the [AUTH] startup lines otherwise.
 */
export async function assertSecurityConfigAtStartup(opts: StartupGuardOptions): Promise<void> {
  const problems = securityConfigProblems(opts);
  if (problems.length > 0) fail(problems);
  if (opts.dbQuery && process.env.NODE_ENV === "production") {
    let row: Record<string, unknown> | undefined;
    try {
      row = (await opts.dbQuery(DB_OWNER_SQL)).rows[0];
    } catch {
      fail([FATAL_DB_OWNER]);
    }
    if (!row || row.is_super === true || Number(row.owned) > 0) fail([FATAL_DB_OWNER]);
  }
  console.log(`[AUTH] app=${opts.appId} jwt_secret_fp=${jwtSecretFingerprint(process.env.JWT_SECRET)}`);
  console.log(`[AUTH] direct_login=${isDirectLoginEnabled()} node_env=${process.env.NODE_ENV ?? ""}`);
}
