/**
 * vitest globalSetup (TH-DB-READY, testing-contract "New Node services (kavach-api …) copy the pattern"): a FRESH local
 * kavach-db:dev container per test run (`p09-kavach-api-test`, 127.0.0.1:56910), database `kavach` built the CAV-B05
 * way — DBA bootstrap as superuser, then the real migrate runner (src/migrate-runner.ts) as kavach_migrator — and the
 * runtime logins kavach_api / kavach_worker for the tests. No environment variable is read; passwords are generated per
 * run. DB tests FAIL (never skip) when DB_READY is false. The container is removed (with its volume) at teardown.
 */
import type { GlobalSetupContext } from "vitest/node";

export default async function setup({ provide }: GlobalSetupContext): Promise<() => Promise<void>> {
  let ready = false;
  let detail = "";
  const env = await import("./__tests__/db-env");
  try {
    if (!env.dockerAvailable()) throw new Error("no docker engine");
    const pw = env.newPasswords();
    const adminBase = await env.startContainer(pw);
    const db = await env.provisionEmptyKavachDb(adminBase, "kavach", pw);
    const { runKavachMigrations } = await import("./migrate-runner");
    const pool = env.poolFor(db.migratorUrl, 2);
    try {
      await runKavachMigrations(pool, () => undefined);
    } finally {
      await pool.end();
    }
    provide("kavachDb", { ...db, passwords: pw });
    ready = true;
  } catch (e) {
    detail = (e as Error).message;
  }
  provide("DB_READY", ready);
  console.log(
    `[test-global-setup] kavach test database ${ready ? "ready: DB-backed tests will run" : `NOT available (${detail}): DB-backed tests will FAIL`}`,
  );
  return async () => {
    try {
      env.removeContainer();
    } catch {
      // container already gone
    }
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    DB_READY: boolean;
    kavachDb: import("./__tests__/db-env").KavachTestDb & { passwords: import("./__tests__/db-env").Passwords };
  }
}
