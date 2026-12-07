/**
 * Throwaway kavach-shaped gate database for the P11 cases (LLD FR-012-tests "DB fixtures": a fresh DB built from 001 + 003;
 * login dopams_api — member of ai_signoff_runtime, NOT the owner — for the client functions and every denial probe).
 * TH-DB-READY: a local kavach-db:pg15 container `p11-ai-signoff-test` on 127.0.0.1:57110; every password is generated per run
 * and exists only in the container and this process (nothing written to disk or logged). Removed with its volume at
 * teardown. Only the local docker engine and 127.0.0.1 are used.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

export const GATE_IMAGE = "kavach-db:pg15";
export const GATE_CONTAINER = "p11-ai-signoff-test";
export const GATE_PORT = 57110;
export const GATE_DB = "gate_kavach";
const REPO = path.resolve(__dirname, "..", "..", "..", "..");
const MIGRATIONS = path.resolve(__dirname, "..", "..", "migrations");

export interface GateDb {
  ready: boolean;
  reason: string;
  /** superuser = owner of every gate object (owner-only probes, fixtures) */
  ownerUrl: string;
  /** dopams_api: LOGIN, member of ai_signoff_runtime, not the owner */
  runtimeUrl: string;
  /** superuser base URL without database (for CREATE DATABASE of per-suite DBs) */
  adminBase: string;
}

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function dockerAvailable(): boolean {
  return spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" }).status === 0;
}

export function removeGateContainer(): void {
  if (docker(["ps", "-a", "--format", "{{.Names}}"]).split("\n").includes(GATE_CONTAINER)) docker(["rm", "-f", "-v", GATE_CONTAINER]);
}

async function waitReady(url: string): Promise<void> {
  let last = "";
  for (let i = 0; i < 120; i++) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      await c.query("SELECT 1");
      await c.end();
      await new Promise((r) => setTimeout(r, 1500)); // the image restarts once after its init phase
      const again = new pg.Client({ connectionString: url });
      await again.connect();
      await again.end();
      return;
    } catch (e) {
      last = (e as Error).message;
      await c.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`gate database did not become ready: ${last}`);
}

/** Applies 001 + 003 (aiSignoffMigrations('kavach')) to an empty database as the superuser. */
export async function buildGateSchema(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query("CREATE EXTENSION IF NOT EXISTS ltree");
    for (const f of ["001_ai_signoff.sql", "003_runtime_grants.sql"]) await c.query(readFileSync(path.join(MIGRATIONS, f), "utf8"));
  } finally {
    await c.end();
  }
}

export async function startGateDb(): Promise<GateDb> {
  const empty = { ownerUrl: "", runtimeUrl: "", adminBase: "" };
  if (!dockerAvailable()) return { ready: false, reason: "no docker engine", ...empty };
  if (spawnSync("docker", ["image", "inspect", GATE_IMAGE], { stdio: "ignore" }).status !== 0) {
    execFileSync("docker", ["build", "-q", "-t", GATE_IMAGE, path.resolve(REPO, "deploy/kavach-db")], { stdio: "ignore" });
  }
  removeGateContainer();
  const su = randomBytes(18).toString("hex");
  const login = randomBytes(18).toString("hex");
  docker(["run", "-d", "--name", GATE_CONTAINER, "-e", `POSTGRES_PASSWORD=${su}`, "-p", `127.0.0.1:${GATE_PORT}:5432`, GATE_IMAGE]);
  const adminBase = `postgres://postgres:${su}@127.0.0.1:${GATE_PORT}`;
  await waitReady(`${adminBase}/postgres`);
  const admin = new pg.Client({ connectionString: `${adminBase}/postgres` });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${GATE_DB}`);
  } finally {
    await admin.end();
  }
  const ownerUrl = `${adminBase}/${GATE_DB}`;
  await buildGateSchema(ownerUrl);
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    // AM-012-1: the api login signs (ai_signoff_signer); the worker login only raises / expires
    await c.query(`CREATE ROLE dopams_api LOGIN PASSWORD ${pg.escapeLiteral(login)} IN ROLE ai_signoff_runtime, ai_signoff_signer`);
    await c.query(`CREATE ROLE dopams_worker LOGIN PASSWORD ${pg.escapeLiteral(login)} IN ROLE ai_signoff_runtime`);
    await c.query(`GRANT CONNECT ON DATABASE ${GATE_DB} TO dopams_api, dopams_worker`);
    await c.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  } finally {
    await c.end();
  }
  return { ready: true, reason: "", ownerUrl, runtimeUrl: `postgres://dopams_api:${login}@127.0.0.1:${GATE_PORT}/${GATE_DB}`, adminBase };
}
