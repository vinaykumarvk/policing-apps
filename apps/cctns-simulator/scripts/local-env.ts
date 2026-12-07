/**
 * Throwaway LOCAL PostgreSQL for the simulator's tests and local runs (TH-DB-READY: "fresh kavach-db:pg15 container",
 * FR-002-tests Setup). Used only when the job/runtime URLs are not set and NODE_ENV is not production.
 *
 * Safety: talks only to the local Docker engine and binds 127.0.0.1; containers are named p03-cctns-sim-* and use
 * host ports 56341–56343. Secrets: the superuser password is generated at container start (openssl-grade random)
 * and lives only in the container's environment; every login password, the token secret and the OAuth client
 * secrets are HMAC-derived from it on demand, so nothing is written to disk, committed or logged.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { runMigrations } from "./migrate";

export const IMAGE = "kavach-db:pg15";
export const LOCAL = {
  test: { name: "p03-cctns-sim-test", port: 56341 },
  dev: { name: "p03-cctns-sim-dev", port: 56342 },
  perf: { name: "p03-cctns-sim-perf", port: 56343 },
} as const;
export type LocalKind = keyof typeof LOCAL;

export interface LocalUrls {
  admin: (db: string) => string;
  migrator: (db: string) => string;
  api: (db: string) => string;
  query: (db: string) => string;
  truth: (db: string) => string;
  secret: (label: string) => string;
  passwords: { migrator: string; app: string; query: string; eval: string };
}

const log = (s: string) => process.stderr.write(`[local-env] ${s}\n`);

function docker(args: string[], input?: string): string {
  return execFileSync("docker", args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
}

export function dockerAvailable(): boolean {
  const host = process.env.DOCKER_HOST ?? "";
  if (host && !host.startsWith("unix://") && !host.startsWith("npipe://")) return false; // local engine only
  return spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" }).status === 0;
}

function running(name: string): boolean {
  return docker(["ps", "--format", "{{.Names}}"]).split("\n").includes(name);
}
function exists(name: string): boolean {
  return docker(["ps", "-a", "--format", "{{.Names}}"]).split("\n").includes(name);
}

export function removeContainer(kind: LocalKind): void {
  const { name } = LOCAL[kind];
  if (exists(name)) docker(["rm", "-f", name]);
}

function superPassword(name: string): string {
  const env = docker(["inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", name]).split("\n");
  const line = env.find((l) => l.startsWith("POSTGRES_PASSWORD="));
  if (!line) throw new Error(`container ${name} has no POSTGRES_PASSWORD`);
  return line.slice("POSTGRES_PASSWORD=".length);
}

export function urlsFor(kind: LocalKind): LocalUrls {
  const { name, port } = LOCAL[kind];
  const su = superPassword(name);
  const derive = (label: string) => createHmac("sha256", su).update(label).digest("hex");
  const passwords = { migrator: derive("role:cctns_sim_migrator"), app: derive("role:cctns_sim_api"), query: derive("role:kavach_api"), eval: derive("role:kavach_analytics") };
  const u = (user: string, pw: string) => (db: string) => `postgres://${user}:${pw}@127.0.0.1:${port}/${db}`;
  return {
    admin: u("postgres", su),
    migrator: u("cctns_sim_migrator", passwords.migrator),
    api: u("cctns_sim_api", passwords.app),
    query: u("kavach_api", passwords.query),
    truth: u("kavach_analytics", passwords.eval),
    secret: (label: string) => derive(`secret:${label}`),
    passwords,
  };
}

async function waitReady(url: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      await c.query("SELECT 1");
      await c.end();
      return;
    } catch {
      await c.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error("local PostgreSQL did not become ready");
}

/** Starts (or, with fresh, recreates) the local container and waits until it accepts connections. */
export async function ensureContainer(kind: LocalKind, fresh: boolean): Promise<LocalUrls> {
  if (process.env.NODE_ENV === "production") throw new Error("FATAL: local throwaway database refused in production");
  if (!dockerAvailable()) throw new Error("docker (local engine) is not available");
  const { name, port } = LOCAL[kind];
  if (fresh) removeContainer(kind);
  if (!running(name)) {
    if (exists(name)) docker(["start", name]);
    else {
      if (spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status !== 0) {
        throw new Error(`image ${IMAGE} missing: docker build -t ${IMAGE} deploy/kavach-db`);
      }
      docker(["run", "-d", "--name", name, "-e", `POSTGRES_PASSWORD=${randomBytes(18).toString("hex")}`, "-p", `127.0.0.1:${port}:5432`, IMAGE]);
      log(`started ${name} on 127.0.0.1:${port} (${IMAGE})`);
    }
  }
  const urls = urlsFor(kind);
  // loopback-only throwaway container without TLS: the local fallback always connects with DATABASE_SSL=false
  process.env.DATABASE_SSL = "false";
  await waitReady(urls.admin("postgres"));
  return urls;
}

/** Creates database `db` (if missing), runs scripts/bootstrap-roles.sql as the superuser, then migrate as the migrator. */
export async function provisionDb(kind: LocalKind, urls: LocalUrls, db: string, opts: { quiet?: boolean } = {}): Promise<void> {
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(db)) throw new Error("bad database name");
  const admin = new pg.Client({ connectionString: urls.admin("postgres") });
  await admin.connect();
  const has = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [db]);
  if (!has.rowCount) await admin.query(`CREATE DATABASE ${db}`);
  await admin.end();
  const p = urls.passwords;
  const script =
    `\\set db ${db}\n\\set migrator_pw '${p.migrator}'\n\\set app_pw '${p.app}'\n\\set query_pw '${p.query}'\n\\set eval_pw '${p.eval}'\n` +
    readFileSync(path.join(__dirname, "bootstrap-roles.sql"), "utf8");
  docker(["exec", "-i", LOCAL[kind].name, "psql", "-U", "postgres", "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-X"], script);
  await runMigrations(urls.migrator(db), opts.quiet ? () => undefined : (s) => log(s));
}
