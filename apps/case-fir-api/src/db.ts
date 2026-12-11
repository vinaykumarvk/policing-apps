// case-fir database pool. The URL is passed in explicitly (never read here). TLS as packages/api-core/src/db.ts
// (DATABASE_SSL, DATABASE_SSL_CA_BASE64, DATABASE_SSL_CA_PATH, DATABASE_SSL_CA), except that DATABASE_SSL=false is an
// explicit operator opt-out honoured in every environment (D-P4-2 runs the production image with DATABASE_SSL=false
// against a private network database); outside a Cloud SQL socket it is logged once at startup.
import fs from "node:fs";
import pg from "pg";

function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

export function resolveSslConfig(url: string, env: NodeJS.ProcessEnv = process.env): pg.PoolConfig["ssl"] {
  if (env.DATABASE_SSL === "false") return undefined;
  if (env.DATABASE_SSL === undefined && env.NODE_ENV !== "production" && isLoopback(url)) return undefined;
  const ca = env.DATABASE_SSL_CA_BASE64
    ? Buffer.from(env.DATABASE_SSL_CA_BASE64, "base64").toString("utf-8")
    : env.DATABASE_SSL_CA_PATH
      ? fs.readFileSync(env.DATABASE_SSL_CA_PATH, "utf-8")
      : env.DATABASE_SSL_CA || undefined;
  return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
}

/** true when the operator turned TLS off for a non-socket database in production (logged at startup). */
export function plaintextInProduction(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "production" && env.DATABASE_SSL === "false" && !url.includes("/cloudsql/");
}

/** PG_POOL_MAX (default 10), DB_STATEMENT_TIMEOUT_MS (default 30 s). */
export function createCaseFirPool(url: string, env: NodeJS.ProcessEnv = process.env): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    max: Number.parseInt(env.PG_POOL_MAX || "10", 10) || 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: Number(env.DB_STATEMENT_TIMEOUT_MS) || 30000,
    ssl: resolveSslConfig(url, env),
    application_name: "case-fir-api",
  });
}
