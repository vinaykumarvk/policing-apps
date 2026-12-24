// raise112 database pool. The URL is passed in, never logged. TLS is on unless DATABASE_SSL=false (needed for the Cloud SQL
// socket) or the host is this machine outside production.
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

/**
 * A connection held for several steps. The pool listens for faults only on resting connections, so without a listener here
 * a database restart would end the whole server. A broken connection is thrown away.
 */
export async function withClient<T>(pool: pg.Pool, f: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  let broken: Error | undefined;
  const onError = (e: Error) => void (broken = e);
  c.on("error", onError);
  try {
    return await f(c);
  } finally {
    c.release(broken);
    c.off("error", onError);
  }
}

export async function inTransaction<T>(pool: pg.Pool, f: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return withClient(pool, async (c) => {
    try {
      await c.query("BEGIN");
      const out = await f(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    }
  });
}

/** PG_POOL_MAX (default 10, at least 3: the feed reader holds one while it saves with another), DB_STATEMENT_TIMEOUT_MS (default 30 s). */
export function createRaisePool(url: string, env: NodeJS.ProcessEnv = process.env): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    max: Math.max(3, Number.parseInt(env.PG_POOL_MAX || "10", 10) || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: Number(env.DB_STATEMENT_TIMEOUT_MS) || 30000,
    ssl: resolveSslConfig(url, env),
    application_name: "raise112-api",
  });
}
