// kavach-api database pools (LLD FR-004 §4.2). The URL is passed in explicitly (never read here), so the runtime
// (kavach_api / kavach_worker) and migrate (kavach_migrator) logins cannot be mixed up (CAV-B05).
import fs from "node:fs";
import pg from "pg";
import type { QueryFn } from "@puda/api-core";

function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

/**
 * Same resolution as packages/api-core/src/db.ts (DATABASE_SSL, DATABASE_SSL_CA_BASE64, DATABASE_SSL_CA_PATH,
 * DATABASE_SSL_CA). One addition for local throwaway databases: outside production, a loopback URL with DATABASE_SSL
 * unset connects without TLS (TLS to 127.0.0.1 protects nothing). Production always needs TLS unless DATABASE_SSL=false
 * on a Cloud SQL unix socket.
 */
export function resolveSslConfig(url: string, env: NodeJS.ProcessEnv = process.env): pg.PoolConfig["ssl"] {
  const production = env.NODE_ENV === "production";
  if (env.DATABASE_SSL === "false") {
    if (production && !url.includes("/cloudsql/")) {
      throw new Error("FATAL: DATABASE_SSL=false is not allowed in production (except Cloud SQL Unix sockets)");
    }
    return undefined;
  }
  if (env.DATABASE_SSL === undefined && !production && isLoopback(url)) return undefined;
  const ca = env.DATABASE_SSL_CA_BASE64
    ? Buffer.from(env.DATABASE_SSL_CA_BASE64, "base64").toString("utf-8")
    : env.DATABASE_SSL_CA_PATH
      ? fs.readFileSync(env.DATABASE_SSL_CA_PATH, "utf-8")
      : env.DATABASE_SSL_CA || undefined;
  return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
}

/** kavachPool: PG_POOL_MAX (default 10), DB_STATEMENT_TIMEOUT_MS (default 30 s). */
export function createKavachPool(url: string, env: NodeJS.ProcessEnv = process.env): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    max: Number.parseInt(env.PG_POOL_MAX || "10", 10) || 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: Number(env.DB_STATEMENT_TIMEOUT_MS) || 30000,
    ssl: resolveSslConfig(url, env),
    application_name: "kavach-api",
  });
}

/** queryPool: CCTNS query login; no pool-level statement_timeout (the query transaction sets it, FR-004 D-4.6). */
export function createQueryPool(url: string, env: NodeJS.ProcessEnv = process.env): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    ssl: resolveSslConfig(url, env),
    application_name: "kavach-query",
  });
}

export function queryFnOf(pool: pg.Pool): QueryFn {
  return (text, params) => pool.query(text, params);
}
