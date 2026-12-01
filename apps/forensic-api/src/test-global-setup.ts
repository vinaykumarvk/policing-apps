/** vitest globalSetup: probe the test database once and provide("dbReady"). */
import type { GlobalSetupContext } from "vitest/node";

export default async function setup({ provide }: GlobalSetupContext): Promise<void> {
  const { query, pool } = await import("./db");
  const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000));
  const check = query("SELECT 1 FROM user_account WHERE username = 'admin' LIMIT 1")
    .then((r) => (r.rowCount ?? 0) > 0)
    .catch(() => false);
  const ready = await Promise.race([check, timeout]);
  provide("dbReady", ready);
  console.log(`[test-global-setup] database ${ready ? "ready: DB-backed tests will run" : "not available: DB-backed tests will skip"}`);
  await pool.end().catch(() => undefined);
}
