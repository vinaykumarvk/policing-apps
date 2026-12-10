/**
 * vitest globalSetup (TH-DB-READY, testing-contract "New Node services (kavach-api …) copy the pattern"): a FRESH local
 * kavach-db:pg15 container per test run (`kv-kavach-api-test-<worktree hash>`, per-worktree 127.0.0.1 port, AM-004-4), database `kavach` built the CAV-B05
 * way — DBA bootstrap as superuser, then the real migrate driver (api-core runMigrationManifest + src/migration-manifest.ts) as kavach_migrator — and the
 * runtime logins kavach_api / kavach_worker for the tests. No database variable is read; passwords are generated per
 * run. DB tests FAIL (never skip) when DB_READY is false. The container is removed (with its volume) at teardown.
 *
 * FR-009 (TS-FR009-INT-01/02/03) additions:
 *  - packages/api-integrations is compiled first, so child worker processes (node --import tsx src/index.ts, which
 *    resolve the package's dist) run the current connector code; vitest itself aliases the package to its src.
 *  - Kafka: KAFKA_BROKERS when exported (the test compose broker, lld/FR-009-tests.md "Environment"); otherwise a fresh
 *    throwaway KRaft broker `kv-kafka-test-<worktree hash>` on a per-worktree port (auto-create off, as in the compose file), removed at
 *    teardown. KAFKA_READY=false makes the Kafka-backed tests FAIL, never skip.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import type { GlobalSetupContext } from "vitest/node";

export default async function setup({ provide }: GlobalSetupContext): Promise<() => Promise<void>> {
  // env-contract ENV-PII_ENCRYPTION_KEY test value policy: generated randomly per test run (never a fixed key)
  if (!process.env.PII_ENCRYPTION_KEY) process.env.PII_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
  let ready = false;
  let detail = "";
  const env = await import("./__tests__/db-env");
  try {
    execFileSync(process.execPath, [resolve(env.REPO, "node_modules/typescript/bin/tsc"), "-p", resolve(env.REPO, "packages/api-integrations/tsconfig.json")], {
      stdio: "inherit",
    });
  } catch (e) {
    console.log(`[test-global-setup] api-integrations build failed (${(e as Error).message}): child worker processes may run stale code`);
  }
  try {
    if (!env.dockerAvailable()) throw new Error("no docker engine");
    const pw = env.newPasswords();
    const adminBase = await env.startContainer(pw);
    const db = await env.provisionEmptyKavachDb(adminBase, "kavach", pw);
    const { runMigrationManifest } = await import("@puda/api-core");
    const { migrationManifest } = await import("./migration-manifest");
    const pool = env.poolFor(db.migratorUrl, 2);
    try {
      await runMigrationManifest(pool, migrationManifest, { log: () => undefined });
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

  const kafkaEnv = await import("./__tests__/helpers/kafka-env");
  let kafkaReady = false;
  let kafkaInfo: { brokers: string; container: string | null } = { brokers: "", container: null };
  try {
    kafkaInfo = await kafkaEnv.ensureKafka(process.env.KAFKA_BROKERS);
    kafkaReady = true;
  } catch (e) {
    console.log(`[test-global-setup] Kafka NOT available (${(e as Error).message}): Kafka-backed tests will FAIL`);
  }
  provide("KAFKA_READY", kafkaReady);
  provide("kafka", kafkaInfo);
  if (kafkaReady) console.log(`[test-global-setup] Kafka ready at ${kafkaInfo.brokers}${kafkaInfo.container ? ` (container ${kafkaInfo.container})` : ""}`);

  return async () => {
    try {
      env.removeContainer();
    } catch {
      // container already gone
    }
    kafkaEnv.removeOwnKafka();
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    DB_READY: boolean;
    kavachDb: import("./__tests__/db-env").KavachTestDb & { passwords: import("./__tests__/db-env").Passwords };
    KAFKA_READY: boolean;
    kafka: { brokers: string; container: string | null };
  }
}
