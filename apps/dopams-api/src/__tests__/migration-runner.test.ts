/**
 * LLD FR-001 D-1 / Part A1 — shared migration runner (TC-001..TC-006).
 * Each test runs in a scratch schema `fr001_rt_<random>` through a pool whose search_path points at it,
 * with fixture migration folders under os.tmpdir(). The schema and folders are dropped afterwards.
 */
import { describe, it, expect, afterEach } from "vitest";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { randomBytes } from "crypto";
import pg from "pg";
import { runMigrations, type MigrationSource } from "@puda/api-core";
import { pool as appPool } from "../db";
import { DB_READY } from "../test-db-ready";

interface Scratch {
  schema: string;
  pool: pg.Pool;
  root: string;
}

const scratches: Scratch[] = [];

async function scratch(): Promise<Scratch> {
  const schema = `fr001_rt_${randomBytes(6).toString("hex")}`;
  await appPool.query(`CREATE SCHEMA ${schema}`);
  const opts = (appPool as unknown as { options: pg.PoolConfig }).options;
  const pool = new pg.Pool({
    connectionString: opts.connectionString,
    ssl: opts.ssl,
    max: 3,
    options: `-c search_path=${schema}`,
  });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "fr001-rt-"));
  const s = { schema, pool, root };
  scratches.push(s);
  return s;
}

async function folder(s: Scratch, name: string, files: Record<string, string>): Promise<string> {
  const dir = path.join(s.root, name);
  await fs.mkdir(dir, { recursive: true });
  for (const [f, sql] of Object.entries(files)) await fs.writeFile(path.join(dir, f), sql);
  return dir;
}

const app = (dir: string, tolerateExistingDb = false): MigrationSource => ({ dir, prefix: "", transactional: false, tolerateExistingDb });
const shared = (dir: string): MigrationSource => ({ dir, prefix: "shared/", transactional: true, tolerateExistingDb: false });
const noLog = () => undefined;

async function keys(s: Scratch): Promise<string[]> {
  const r = await s.pool.query<{ filename: string }>(`SELECT filename FROM _migrations ORDER BY filename`);
  return r.rows.map((x) => x.filename);
}

async function tableExists(s: Scratch, table: string): Promise<boolean> {
  const r = await s.pool.query(`SELECT to_regclass($1) AS t`, [`${s.schema}.${table}`]);
  return r.rows[0].t !== null;
}

afterEach(async () => {
  while (scratches.length) {
    const s = scratches.pop()!;
    await s.pool.end().catch(() => undefined);
    await appPool.query(`DROP SCHEMA IF EXISTS ${s.schema} CASCADE`);
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

describe("runMigrations (LLD FR-001 D-1)", () => {
  it.skipIf(!DB_READY)("TC-001 applies app files before shared files under namespaced keys", async () => {
    const s = await scratch();
    const a = await folder(s, "app", { "001_a.sql": "create table t_app(x int);" });
    const sh = await folder(s, "shared", { "001_a.sql": "create table t_shared(y int);" });
    const res = await runMigrations({ pool: s.pool, sources: [app(a), shared(sh)], log: noLog });
    expect(res.applied).toEqual(["001_a.sql", "shared/001_a.sql"]);
    expect(res.skipped).toEqual([]);
    expect(await tableExists(s, "t_app")).toBe(true);
    expect(await tableExists(s, "t_shared")).toBe(true);
    expect(await keys(s)).toEqual(["001_a.sql", "shared/001_a.sql"]);
  });

  it.skipIf(!DB_READY)("TC-002 a second run is a no-op (AC-001-4)", async () => {
    const s = await scratch();
    const a = await folder(s, "app", { "001_a.sql": "create table t_app(x int);" });
    const sh = await folder(s, "shared", { "001_a.sql": "create table t_shared(y int);" });
    const sources = [app(a), shared(sh)];
    await runMigrations({ pool: s.pool, sources, log: noLog });
    // A third file that raises: recorded before the second run, so it must never execute.
    await fs.writeFile(path.join(a, "002_raise.sql"), "do $$ begin raise exception 'must not run'; end $$;");
    await s.pool.query(`INSERT INTO _migrations (filename) VALUES ('002_raise.sql')`);
    const second = await runMigrations({ pool: s.pool, sources, log: noLog });
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([]);
  });

  it.skipIf(!DB_READY)("TC-003 a failing shared file is rolled back and not recorded", async () => {
    const s = await scratch();
    const a = await folder(s, "app", {});
    const sh = await folder(s, "shared", {
      "002_bad.sql": "create table t_half(z int); insert into t_half values ('x');",
    });
    await expect(runMigrations({ pool: s.pool, sources: [app(a), shared(sh)], log: noLog })).rejects.toThrow(
      /^shared\/002_bad\.sql:/,
    );
    expect(await tableExists(s, "t_half")).toBe(false);
    expect(await keys(s)).not.toContain("shared/002_bad.sql");
  });

  it.skipIf(!DB_READY)("TC-004 shared files stay strict on an existing DB", async () => {
    const s = await scratch();
    await s.pool.query(`create table t_existing(x int)`);
    const a = await folder(s, "app", { "001_ok.sql": "create table if not exists t_app(x int);" });
    const sh = await folder(s, "shared", { "001_bad.sql": "select * from no_such_table;" });
    await expect(
      runMigrations({ pool: s.pool, sources: [app(a, true), shared(sh)], log: noLog }),
    ).rejects.toThrow(/^shared\/001_bad\.sql:/);
    expect(await keys(s)).not.toContain("shared/001_bad.sql");
  });

  it.skipIf(!DB_READY)("TC-005 app files keep the legacy existing-DB tolerance (production runner)", async () => {
    const s = await scratch();
    await s.pool.query(`create table t_pre(x int)`);
    const a = await folder(s, "app", { "001_dup.sql": "create table t_pre(x int);" });
    const sh = await folder(s, "shared", {});
    const logs: string[] = [];
    const res = await runMigrations({ pool: s.pool, sources: [app(a, true), shared(sh)], log: (m) => logs.push(m) });
    expect(res.skipped).toEqual(["001_dup.sql"]);
    expect(res.applied).toEqual([]);
    expect(await keys(s)).toContain("001_dup.sql");
    expect(logs.some((m) => m.startsWith("Skipped (existing DB): 001_dup.sql"))).toBe(true);
  });

  it.skipIf(!DB_READY)("TC-006 non-transactional app files with their own BEGIN/COMMIT apply unchanged", async () => {
    const s = await scratch();
    const a = await folder(s, "app", {
      "001_txn.sql": "BEGIN;\ncreate table t_txn(x int);\ninsert into t_txn values (1);\nCOMMIT;",
    });
    const sh = await folder(s, "shared", {});
    const res = await runMigrations({ pool: s.pool, sources: [app(a), shared(sh)], log: noLog });
    expect(res.applied).toEqual(["001_txn.sql"]);
    expect(await keys(s)).toContain("001_txn.sql");
    const r = await s.pool.query(`select count(*)::int as n from t_txn`);
    expect(r.rows[0].n).toBe(1);
  });
});
