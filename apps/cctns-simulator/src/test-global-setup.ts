/**
 * vitest globalSetup (TH-DB-READY, FR-002-tests "Setup"): a FRESH local kavach-db:pg15 container per test run
 * (p03-cctns-sim-test, 127.0.0.1:56341, removed at teardown). Each DB test file builds its own database in it
 * (scripts/bootstrap-roles.sql, then migrate as cctns_sim_migrator) through src/__tests__/helpers.ts.
 * Provides DB_READY and the derived throwaway credentials; nothing is written to disk.
 */
import type { GlobalSetupContext } from "vitest/node";

export default async function setup({ provide }: GlobalSetupContext): Promise<() => Promise<void>> {
  let ready = false;
  let detail = "";
  try {
    const { ensureContainer, provisionDb, urlsFor } = await import("../scripts/local-env");
    await ensureContainer("test", true);
    const u = urlsFor("test");
    // one database built the FR-002 §3.5 way (bootstrap-roles.sql as superuser, then migrate as the migrator);
    // test files copy it (CREATE DATABASE … TEMPLATE) so role bootstrap never runs concurrently
    await provisionDb("test", u, "t_template", { quiet: true });
    provide("simDb", { admin: u.admin("postgres"), passwords: u.passwords, port: 56341 });
    ready = true;
  } catch (e) {
    detail = (e as Error).message;
  }
  provide("DB_READY", ready);
  console.log(`[test-global-setup] cctns_sim test database ${ready ? "ready: DB-backed tests will run" : `NOT available (${detail}): DB-backed tests will FAIL`}`);
  return async () => {
    if (!ready) return;
    const { removeContainer } = await import("../scripts/local-env");
    removeContainer("test");
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    DB_READY: boolean;
    simDb: { admin: string; passwords: { migrator: string; app: string; query: string; eval: string }; port: number };
  }
}
