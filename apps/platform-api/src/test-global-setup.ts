/**
 * vitest globalSetup (TH-DB-READY pattern, LLD FR-008-tests "Setup"): a FRESH local kavach-db:dev container per test
 * run, database `policing_platform` built by runPlatformMigrations (001-006, seedHierarchy, syncAppRegistry) and used
 * as a TEMPLATE — every DB test file clones its own database from it (CREATE DATABASE … TEMPLATE), so files never
 * share rows. The container is removed at teardown.
 *
 * Safety: local Docker engine only, 127.0.0.1 only; container `p07-platform-api-test` on port 56750 (overridable with
 * PLATFORM_TEST_DB_CONTAINER / PLATFORM_TEST_DB_PORT for parallel runs). The superuser password is generated per run
 * and lives only in the container and in this process; nothing is written to disk or logged.
 * DB tests FAIL (never skip) when DB_READY is false. In CI DB_READY=false fails the job.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import type { GlobalSetupContext } from "vitest/node";

const IMAGE = "kavach-db:dev";
const NAME = process.env.PLATFORM_TEST_DB_CONTAINER ?? "p07-platform-api-test";
const PORT = Number(process.env.PLATFORM_TEST_DB_PORT ?? 56750);
export const TEMPLATE_DB = "policing_platform";

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function localDocker(): boolean {
  const host = process.env.DOCKER_HOST ?? "";
  if (host && !host.startsWith("unix://") && !host.startsWith("npipe://")) return false;
  return spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" }).status === 0;
}

function removeContainer(): void {
  if (docker(["ps", "-a", "--format", "{{.Names}}"]).split("\n").includes(NAME)) docker(["rm", "-f", NAME]);
}

async function waitReady(url: string): Promise<void> {
  const { Client } = await import("pg");
  let last = "";
  for (let i = 0; i < 90; i++) {
    const client = new Client({ connectionString: url });
    try {
      await client.connect();
      await client.query("SELECT 1");
      await client.end();
      // the image's init scripts restart the server once; make sure it is the final instance
      await new Promise((r) => setTimeout(r, 1500));
      const again = new Client({ connectionString: url });
      await again.connect();
      await again.end();
      return;
    } catch (e) {
      last = (e as Error).message;
      await client.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`database did not become ready: ${last}`);
}

export default async function setup({ provide }: GlobalSetupContext): Promise<() => Promise<void>> {
  let ready = false;
  let detail = "";
  try {
    if (!localDocker()) throw new Error("no local docker engine");
    if (spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status !== 0) {
      execFileSync("docker", ["build", "-q", "-t", IMAGE, resolve(__dirname, "../../../deploy/kavach-db")], { stdio: "ignore" });
    }
    removeContainer();
    const password = randomBytes(18).toString("hex");
    docker(["run", "-d", "--name", NAME, "-e", `POSTGRES_PASSWORD=${password}`, "-p", `127.0.0.1:${PORT}:5432`, IMAGE]);
    const admin = (db: string) => `postgres://postgres:${password}@127.0.0.1:${PORT}/${db}`;
    await waitReady(admin("postgres"));

    const { Client, Pool } = await import("pg");
    const c = new Client({ connectionString: admin("postgres") });
    await c.connect();
    await c.query(`CREATE DATABASE ${TEMPLATE_DB}`);
    await c.end();
    const pool = new Pool({ connectionString: admin(TEMPLATE_DB), max: 2 });
    try {
      const { runPlatformMigrations } = await import("./migrate-runner");
      await runPlatformMigrations(pool, { log: () => undefined });
    } finally {
      await pool.end();
    }
    provide("platformDb", { adminBase: `postgres://postgres:${password}@127.0.0.1:${PORT}`, template: TEMPLATE_DB });
    ready = true;
  } catch (e) {
    detail = (e as Error).message;
  }
  provide("DB_READY", ready);
  console.log(
    `[test-global-setup] platform test database ${ready ? "ready: DB-backed tests will run" : `NOT available (${detail}): DB-backed tests will FAIL`}`,
  );
  return async () => {
    try {
      removeContainer();
    } catch {
      /* already gone */
    }
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    DB_READY: boolean;
    platformDb: { adminBase: string; template: string };
  }
}
