// Throwaway kavach test database (TH-DB-READY; CAV-B05). Shared by src/test-global-setup.ts and the migrate test.
// A local kavach-db:dev container `kv-kavach-api-test-<worktree hash>` on a per-worktree 127.0.0.1 port (test-slot.ts); every password is generated per run and
// lives only in the container and this process (nothing written to disk or logged). Safety: only the local docker
// engine and 127.0.0.1 are used; the container is removed (with its volume) at teardown.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client, Pool } from "pg";
import { TEST_DB_CONTAINER, TEST_DB_PORT } from "./test-slot";

export const IMAGE = "kavach-db:dev";
// AM-004-4: per-worktree name and port (test-slot.ts), no environment variable.
export const CONTAINER = TEST_DB_CONTAINER;
export const PORT = TEST_DB_PORT;
export const REPO = resolve(__dirname, "../../../..");

export interface KavachTestDb {
  /** superuser base URL without database */
  adminBase: string;
  db: string;
  migratorUrl: string;
  apiUrl: string;
  workerUrl: string;
  analyticsUrl: string;
}

export interface Passwords {
  superuser: string;
  migrator: string;
  login: string;
}

function docker(args: string[], input?: string): string {
  return execFileSync("docker", args, { encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
}

export function dockerAvailable(): boolean {
  return spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" }).status === 0;
}

export function removeContainer(): void {
  if (docker(["ps", "-a", "--format", "{{.Names}}"]).split("\n").includes(CONTAINER)) docker(["rm", "-f", "-v", CONTAINER]);
}

export function newPasswords(): Passwords {
  return { superuser: randomBytes(18).toString("hex"), migrator: randomBytes(18).toString("hex"), login: randomBytes(18).toString("hex") };
}

async function waitReady(url: string): Promise<void> {
  let last = "";
  for (let i = 0; i < 120; i++) {
    const client = new Client({ connectionString: url });
    try {
      await client.connect();
      await client.query("SELECT 1");
      await client.end();
      await new Promise((r) => setTimeout(r, 1500)); // the image restarts once after its init phase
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

export async function startContainer(pw: Passwords): Promise<string> {
  if (spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status !== 0) {
    execFileSync("docker", ["build", "-q", "-t", IMAGE, resolve(REPO, "deploy/kavach-db")], { stdio: "ignore" });
  }
  removeContainer();
  docker(["run", "-d", "--name", CONTAINER, "-e", `POSTGRES_PASSWORD=${pw.superuser}`, "-p", `127.0.0.1:${PORT}:5432`, IMAGE]);
  const adminBase = `postgres://postgres:${pw.superuser}@127.0.0.1:${PORT}`;
  await waitReady(`${adminBase}/postgres`);
  return adminBase;
}

/**
 * Builds an EMPTY kavach database the deployed way: superuser creates the database, the superuser-only extensions and
 * the kavach/analytics schemas, then runs the DBA bootstrap (deploy/db-roles/bootstrap.sql: kavach_migrator owns,
 * logins kavach_api / kavach_worker / kavach_analytics). Migrations are NOT run here.
 */
export async function provisionEmptyKavachDb(adminBase: string, db: string, pw: Passwords): Promise<KavachTestDb> {
  if (!/^[a-z_][a-z0-9_]*$/.test(db)) throw new Error("bad db name");
  const admin = new Client({ connectionString: `${adminBase}/postgres` });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${db}`);
  } finally {
    await admin.end();
  }
  const c = new Client({ connectionString: `${adminBase}/${db}` });
  await c.connect();
  try {
    for (const ext of ["ltree", "postgis", "vector", "timescaledb"]) await c.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
    await c.query("CREATE SCHEMA IF NOT EXISTS kavach");
    await c.query("CREATE SCHEMA IF NOT EXISTS analytics");
  } finally {
    await c.end();
  }
  const bootstrap = readFileSync(resolve(REPO, "deploy/db-roles/bootstrap.sql"), "utf8");
  docker(
    [
      "exec", "-i", CONTAINER, "psql", "-U", "postgres", "-d", db, "-X", "-q", "-v", "ON_ERROR_STOP=1",
      "-v", `db=${db}`, "-v", "migrator=kavach_migrator", "-v", "logins=kavach_api,kavach_worker,kavach_analytics",
      "-v", "schemas=public,kavach,analytics", "-v", `migrator_password=${pw.migrator}`, "-v", `login_password=${pw.login}`,
      "-f", "-",
    ],
    bootstrap,
  );
  const a = new Client({ connectionString: `${adminBase}/postgres` });
  await a.connect();
  try {
    await a.query(`GRANT CONNECT ON DATABASE ${db} TO kavach_api, kavach_worker, kavach_analytics`);
  } finally {
    await a.end();
  }
  const host = `127.0.0.1:${PORT}/${db}`;
  return {
    adminBase,
    db,
    migratorUrl: `postgres://kavach_migrator:${pw.migrator}@${host}`,
    apiUrl: `postgres://kavach_api:${pw.login}@${host}`,
    workerUrl: `postgres://kavach_worker:${pw.login}@${host}`,
    analyticsUrl: `postgres://kavach_analytics:${pw.login}@${host}`,
  };
}

export function poolFor(url: string, max = 4): Pool {
  return new Pool({ connectionString: url, max });
}
