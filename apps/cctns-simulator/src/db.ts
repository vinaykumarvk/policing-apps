/**
 * PostgreSQL pools for the simulator (LLD FR-003 §2 "DB pool", FR-002 §7).
 * Same SSL resolution as packages/api-core/src/db.ts resolveSslConfig (DATABASE_SSL, DATABASE_SSL_CA_BASE64,
 * DATABASE_SSL_CA_PATH, DATABASE_SSL_CA); the URL is passed in explicitly so the runtime (CCTNS_SIM_DATABASE_URL)
 * and job (CCTNS_SIM_MIGRATOR_DATABASE_URL) logins can never be mixed up.
 */
import fs from "node:fs";
import pg from "pg";

export function resolveSslConfig(url: string): pg.PoolConfig["ssl"] {
  if (process.env.DATABASE_SSL === "false") {
    if (process.env.NODE_ENV === "production" && !url.includes("/cloudsql/")) {
      throw new Error("FATAL: DATABASE_SSL=false is not allowed in production (except Cloud SQL Unix sockets)");
    }
    return undefined;
  }
  const ca = process.env.DATABASE_SSL_CA_BASE64
    ? Buffer.from(process.env.DATABASE_SSL_CA_BASE64, "base64").toString("utf-8")
    : process.env.DATABASE_SSL_CA_PATH
      ? fs.readFileSync(process.env.DATABASE_SSL_CA_PATH, "utf-8")
      : process.env.DATABASE_SSL_CA || undefined;
  return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
}

export function createPool(url: string, opts: { max?: number; connectionTimeoutMillis?: number } = {}): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    max: opts.max ?? (Number.parseInt(process.env.PG_POOL_MAX || "10", 10) || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: opts.connectionTimeoutMillis ?? 5000,
    ssl: resolveSslConfig(url),
  });
}

/** Required URL from the environment, else a FATAL naming only the variable (never its value). */
export function requireUrl(name: "CCTNS_SIM_DATABASE_URL" | "CCTNS_SIM_MIGRATOR_DATABASE_URL"): string {
  const v = name === "CCTNS_SIM_DATABASE_URL" ? process.env.CCTNS_SIM_DATABASE_URL : process.env.CCTNS_SIM_MIGRATOR_DATABASE_URL;
  if (!v) throw new Error(`FATAL: ${name} must be set`);
  return v;
}
