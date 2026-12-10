// ADR-006 Phase 3 D-P3-4: the one migration driver (runner + manifest + entry point). Unit tests over a recording fake
// pool and throwaway SQL directories; the byte-identical database contract is the oracle's (checks/schema.sh), the
// per-service orders are pinned by the service suites (kavach migrate.test.ts, platform hierarchy.test.ts).
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../migrations/hierarchy-backfill", () => ({
  applyHierarchyBackfill: vi.fn(async () => ({ updated: 0, unchanged: 0, unmapped: [] })),
}));

import { applyHierarchyBackfill } from "../migrations/hierarchy-backfill";
import { DEFAULT_LEDGER, runMigrations, SHARED_MIGRATIONS_DIR, type MigrationSource } from "../migrations/runner";
import {
  isDatabaseStarting,
  manifestSources,
  migrateFromManifest,
  resolveMigratorUrl,
  runMigrationManifest,
  waitForDatabase,
  type MigrationManifest,
} from "../migrations/manifest";

interface FakeState {
  ledger: Set<string>;
  tables: number;
  queries: string[];
  failOn: Set<string>;
  ended: number;
}

/** A pool that records every statement; SQL whose text is in failOn throws. */
function fakePool(state: Partial<FakeState> = {}): Pool & { state: FakeState } {
  const s: FakeState = { ledger: new Set(), tables: 0, queries: [], failOn: new Set(), ended: 0, ...state };
  const run = async (sql: string, params?: unknown[]) => {
    s.queries.push(params ? `${sql.trim()} ${JSON.stringify(params)}` : sql.trim());
    if (s.failOn.has(sql.trim())) throw new Error(`boom: ${sql.trim()}`);
    if (/^SELECT filename FROM/.test(sql.trim())) return { rows: [...s.ledger].map((filename) => ({ filename })), rowCount: s.ledger.size };
    if (/count\(\*\)::int AS n FROM information_schema\.tables/.test(sql)) return { rows: [{ n: s.tables }], rowCount: 1 };
    const ins = sql.match(/^INSERT INTO (\S+) \(filename\)/);
    if (ins && params) s.ledger.add(String(params[0]));
    return { rows: [], rowCount: 0 };
  };
  const pool = {
    state: s,
    query: run,
    connect: async () => ({ query: run, release: () => undefined }),
    end: async () => {
      s.ended += 1;
    },
  };
  return pool as unknown as Pool & { state: FakeState };
}

let root: string;
function sqlDir(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
  return dir;
}
const applied = (p: { state: FakeState }) => p.state.queries.filter((q) => q.startsWith("-- "));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mig-driver-"));
  vi.mocked(applyHierarchyBackfill).mockClear();
});
afterEach(() => vi.restoreAllMocks());

describe("runMigrations — order and keys", () => {
  it("applies sources in order, each sorted by filename, keys = prefix + file; explicit files keep their order", async () => {
    const app = sqlDir("app", { "002_b.sql": "-- app 002", "001_a.sql": "-- app 001", "notes.txt": "x" });
    const extra = sqlDir("extra", { "003_z.sql": "-- extra 003", "001_y.sql": "-- extra 001" });
    const pool = fakePool();
    const log: string[] = [];
    const r = await runMigrations({
      pool,
      log: (m) => log.push(m),
      sources: [
        { dir: app, prefix: "", transactional: false, tolerateExistingDb: false },
        { dir: extra, files: ["003_z.sql", join(extra, "001_y.sql")], prefix: "x/", transactional: true, tolerateExistingDb: false },
      ],
    });
    expect(r.applied).toEqual(["001_a.sql", "002_b.sql", "x/003_z.sql", "x/001_y.sql"]);
    expect(applied(pool)).toEqual(["-- app 001", "-- app 002", "-- extra 003", "-- extra 001"]);
    expect(log).toEqual(["Applied: 001_a.sql", "Applied: 002_b.sql", "Applied: x/003_z.sql", "Applied: x/001_y.sql"]);
    // transactional files: BEGIN; file; INSERT; COMMIT
    const i = pool.state.queries.indexOf("-- extra 003");
    expect(pool.state.queries.slice(i - 1, i + 3)).toEqual([
      "BEGIN",
      "-- extra 003",
      'INSERT INTO _migrations (filename) VALUES ($1) ["x/003_z.sql"]',
      "COMMIT",
    ]);
  });

  it("a second run with the keys in the ledger applies nothing (idempotent)", async () => {
    const app = sqlDir("app", { "001_a.sql": "-- a", "002_b.sql": "-- b" });
    const pool = fakePool();
    const src: MigrationSource[] = [{ dir: app, prefix: "", transactional: true, tolerateExistingDb: false }];
    await runMigrations({ pool, log: () => undefined, sources: src });
    pool.state.queries.length = 0;
    const r = await runMigrations({ pool, log: () => undefined, sources: src });
    expect(r.applied).toEqual([]);
    expect(applied(pool)).toEqual([]);
  });

  it("match filters a listed directory; an explicit file that does not exist fails before the database is touched", async () => {
    const dir = sqlDir("kv", { "000_x.sql": "-- 000", "001_schema.sql": "-- 001", "002_p.sql": "-- 002", "010_q.sql": "-- 010" });
    const pool = fakePool();
    const r = await runMigrations({
      pool,
      log: () => undefined,
      sources: [{ dir, match: /^(?!00[01]_)\d{3}_.*\.sql$/, prefix: "", transactional: true, tolerateExistingDb: false }],
    });
    expect(r.applied).toEqual(["002_p.sql", "010_q.sql"]);
    const p2 = fakePool();
    await expect(
      runMigrations({ pool: p2, log: () => undefined, sources: [{ dir, files: ["009_missing.sql"], prefix: "", transactional: true, tolerateExistingDb: false }] }),
    ).rejects.toThrow("009_missing.sql missing");
    expect(p2.state.queries).toEqual([]);
  });

  it("a per-file transform rewrites the SQL before it runs", async () => {
    const dir = sqlDir("t", { "001_a.sql": "-- raw" });
    const pool = fakePool();
    await runMigrations({
      pool,
      log: () => undefined,
      sources: [{ dir, prefix: "", transactional: true, tolerateExistingDb: false, transform: (_f, sql) => sql.replace("raw", "cooked") }],
    });
    expect(applied(pool)).toEqual(["-- cooked"]);
  });
});

describe("runMigrations — allow-list", () => {
  it("applies only allow-listed files, logs every other file as skipped-by-allow-list on every run", async () => {
    const dir = sqlDir("shared", { "001_gov.sql": "-- 001", "002_dl.sql": "-- 002", "005_idem.sql": "-- 005", "010_nl.sql": "-- 010" });
    const pool = fakePool();
    const src: MigrationSource[] = [{ dir, allowList: ["010_nl.sql", "002_dl.sql"], prefix: "shared/", transactional: true, tolerateExistingDb: false }];
    for (const run of [1, 2]) {
      const log: string[] = [];
      const r = await runMigrations({ pool, log: (m) => log.push(m), sources: src });
      expect(r.applied).toEqual(run === 1 ? ["shared/002_dl.sql", "shared/010_nl.sql"] : []);
      expect(r.skippedByAllowList).toEqual(["shared/001_gov.sql", "shared/005_idem.sql"]);
      expect(log.filter((l) => l.startsWith("Skipped (allow-list): "))).toHaveLength(2);
      expect(log.some((l) => l.includes("Skipped (allow-list): shared/001_gov.sql"))).toBe(true);
    }
  });

  it("an allow-list naming a missing file fails before the database is touched", async () => {
    const dir = sqlDir("shared", { "002_dl.sql": "-- 002" });
    const pool = fakePool();
    await expect(
      runMigrations({ pool, log: () => undefined, sources: [{ dir, allowList: ["002_dl.sql", "011_gone.sql"], prefix: "shared/", transactional: true, tolerateExistingDb: false }] }),
    ).rejects.toThrow("allow-list names missing files: 011_gone.sql");
    expect(pool.state.queries).toEqual([]);
  });
});

describe("runMigrations — strictness and legacy tolerance", () => {
  it("tolerateExistingDb on a DB that already had tables: a failing file is logged, recorded and skipped", async () => {
    const dir = sqlDir("app", { "001_a.sql": "-- a", "002_bad.sql": "-- bad", "003_c.sql": "-- c" });
    const pool = fakePool({ tables: 3, failOn: new Set(["-- bad"]) });
    const log: string[] = [];
    const r = await runMigrations({ pool, log: (m) => log.push(m), sources: [{ dir, prefix: "", transactional: false, tolerateExistingDb: true }] });
    expect(r.applied).toEqual(["001_a.sql", "003_c.sql"]);
    expect(r.skipped).toEqual(["002_bad.sql"]);
    expect(pool.state.ledger.has("002_bad.sql")).toBe(true);
    expect(log.some((l) => l.startsWith("Skipped (existing DB): 002_bad.sql — boom"))).toBe(true);
  });

  it("the same failure on an empty DB (or without tolerance) stops the runner", async () => {
    const dir = sqlDir("app", { "001_bad.sql": "-- bad", "002_c.sql": "-- c" });
    const empty = fakePool({ tables: 0, failOn: new Set(["-- bad"]) });
    await expect(runMigrations({ pool: empty, log: () => undefined, sources: [{ dir, prefix: "", transactional: false, tolerateExistingDb: true }] })).rejects.toThrow(
      "001_bad.sql: boom",
    );
    const strict = fakePool({ tables: 5, failOn: new Set(["-- bad"]) });
    await expect(runMigrations({ pool: strict, log: () => undefined, sources: [{ dir, prefix: "", transactional: false, tolerateExistingDb: false }] })).rejects.toThrow(
      "001_bad.sql: boom",
    );
    expect(strict.state.ledger.size).toBe(0);
  });

  it("a transactional failure rolls back, is not recorded and stops the runner (no tolerance, ever)", async () => {
    const dir = sqlDir("app", { "001_bad.sql": "-- bad", "002_c.sql": "-- c" });
    const pool = fakePool({ tables: 5, failOn: new Set(["-- bad"]) });
    await expect(runMigrations({ pool, log: () => undefined, sources: [{ dir, prefix: "", transactional: true, tolerateExistingDb: true }] })).rejects.toThrow(
      "001_bad.sql: boom",
    );
    expect(pool.state.queries).toContain("ROLLBACK");
    expect(pool.state.ledger.size).toBe(0);
    expect(applied(pool)).toEqual(["-- bad"]);
  });
});

describe("runMigrations — ledger table option and always-apply", () => {
  it("default ledger is public _migrations; a ledger option creates and uses its own table", async () => {
    const dir = sqlDir("p", { "001_a.sql": "-- a" });
    const def = fakePool();
    await runMigrations({ pool: def, log: () => undefined, sources: [{ dir, prefix: "", transactional: true, tolerateExistingDb: false }] });
    expect(def.state.queries[0]).toBe(DEFAULT_LEDGER.create[0].trim());
    expect(def.state.queries).toContain("SELECT filename FROM _migrations");

    const pool = fakePool();
    await runMigrations({
      pool,
      log: () => undefined,
      ledger: { table: "platform.schema_migrations", create: ["CREATE SCHEMA IF NOT EXISTS platform", "CREATE TABLE IF NOT EXISTS platform.schema_migrations (filename TEXT PRIMARY KEY)"] },
      sources: [{ dir, prefix: "", transactional: true, tolerateExistingDb: false }],
    });
    expect(pool.state.queries.slice(0, 3)).toEqual([
      "CREATE SCHEMA IF NOT EXISTS platform",
      "CREATE TABLE IF NOT EXISTS platform.schema_migrations (filename TEXT PRIMARY KEY)",
      "SELECT filename FROM platform.schema_migrations",
    ]);
    expect(pool.state.queries).toContain('INSERT INTO platform.schema_migrations (filename) VALUES ($1) ["001_a.sql"]');
    expect(pool.state.queries.some((q) => q.includes("_migrations (filename)") && !q.includes("platform."))).toBe(false);
  });

  it("rejects a ledger table name that is not a plain (schema.)identifier", async () => {
    await expect(
      runMigrations({ pool: fakePool(), log: () => undefined, sources: [], ledger: { table: "x; DROP TABLE y", create: [] } }),
    ).rejects.toThrow("invalid ledger table name");
  });

  it("always-apply files run after every source on EVERY run, one transaction each, never recorded", async () => {
    const dir = sqlDir("app", { "001_a.sql": "-- a" });
    const grants = sqlDir("grants", { "grants.sql": "-- grants" });
    const pool = fakePool();
    for (const run of [1, 2]) {
      const log: string[] = [];
      pool.state.queries.length = 0;
      await runMigrations({
        pool,
        log: (m) => log.push(m),
        sources: [{ dir, prefix: "", transactional: true, tolerateExistingDb: false }],
        alwaysApply: [join(grants, "grants.sql")],
      });
      expect(applied(pool)).toEqual(run === 1 ? ["-- a", "-- grants"] : ["-- grants"]);
      expect(log[log.length - 1]).toBe("Re-applied: grants.sql");
      const g = pool.state.queries.indexOf("-- grants");
      expect(pool.state.queries.slice(g - 1, g + 2)).toEqual(["BEGIN", "-- grants", "COMMIT"]);
    }
    expect([...pool.state.ledger]).toEqual(["001_a.sql"]);
  });
});

describe("manifests — sources, dev mode and hooks", () => {
  const base = (over: Partial<MigrationManifest> = {}): MigrationManifest => ({
    name: "Test API",
    database: { whenUnset: "fail", pool: () => fakePool() },
    sources: [],
    ...over,
  });

  it("shared: true resolves to the api-core shared directory under the shared/ prefix", () => {
    const [s] = manifestSources(base({ sources: [{ shared: true, allowList: ["a.sql"], transactional: true, tolerateExistingDb: false }] }), false);
    expect(s).toEqual({ dir: SHARED_MIGRATIONS_DIR, prefix: "shared/", allowList: ["a.sql"], transactional: true, tolerateExistingDb: false });
  });

  it("dev mode is strict: legacy tolerance is off (deployed mode keeps it)", () => {
    const m = base({ sources: [{ dir: "/x", prefix: "", transactional: false, tolerateExistingDb: true }] });
    expect(manifestSources(m, false)[0].tolerateExistingDb).toBe(true);
    expect(manifestSources(m, true)[0].tolerateExistingDb).toBe(false);
  });

  it("post-migrate hooks run on every run after the migrations; bootstrap hooks only when asked; dev steps only in dev", async () => {
    const dir = sqlDir("app", { "001_a.sql": "-- a" });
    const order: string[] = [];
    const m = base({
      sources: [{ dir, prefix: "", transactional: true, tolerateExistingDb: false }],
      dev: { hierarchyBackfill: "dopams" },
      postMigrate: [() => void order.push("seed"), () => void order.push("sync")],
      bootstrap: [() => void order.push("admin")],
    });
    const pool = fakePool();
    await runMigrationManifest(pool, m, { log: () => undefined });
    expect(order).toEqual(["seed", "sync"]);
    expect(applyHierarchyBackfill).not.toHaveBeenCalled();
    order.length = 0;
    await runMigrationManifest(pool, m, { log: () => undefined, dev: true, bootstrap: true });
    expect(order).toEqual(["seed", "sync", "admin"]);
    expect(applyHierarchyBackfill).toHaveBeenCalledTimes(1);
    expect(vi.mocked(applyHierarchyBackfill).mock.calls[0][1]).toBe("dopams");
  });
});

describe("entry point — URL resolution, skip / fail, summary, wait-for-database, no URL in logs", () => {
  const URL_A = "postgres://migrator:pw-a@db.internal:5432/app";

  it("<P>_MIGRATOR_DATABASE_URL, else <P>_DATABASE_URL, else DATABASE_URL; DATABASE_URL only without a prefix", () => {
    expect(resolveMigratorUrl("APP", { APP_MIGRATOR_DATABASE_URL: "m", APP_DATABASE_URL: "a", DATABASE_URL: "d" })).toBe("m");
    expect(resolveMigratorUrl("APP", { APP_DATABASE_URL: "a", DATABASE_URL: "d" })).toBe("a");
    expect(resolveMigratorUrl("APP", { DATABASE_URL: "d" })).toBe("d");
    expect(resolveMigratorUrl(undefined, { APP_DATABASE_URL: "a", DATABASE_URL: "d" })).toBe("d");
    expect(resolveMigratorUrl("APP", {})).toBeUndefined();
  });

  it("whenUnset skip logs and opens no pool; fail throws naming the variables", async () => {
    const opened = vi.fn(() => fakePool());
    const out: string[] = [];
    const ran = await migrateFromManifest(
      { name: "p", logPrefix: "migrate-runner: ", database: { whenUnset: "skip", pool: opened }, sources: [] },
      { env: {}, out: (l) => out.push(l) },
    );
    expect(ran).toBe(false);
    expect(out).toEqual(["migrate-runner: DATABASE_URL not set, skipping migrations"]);
    expect(opened).not.toHaveBeenCalled();
    await expect(
      migrateFromManifest({ name: "k", database: { envPrefix: "KV", whenUnset: "fail", pool: opened }, sources: [] }, { env: {}, out: () => undefined }),
    ).rejects.toThrow("FATAL: KV_MIGRATOR_DATABASE_URL or KV_DATABASE_URL must be set");
  });

  it("opens the pool with the resolved URL, prints start / summary lines without the URL, and closes the pool", async () => {
    const dir = sqlDir("app", { "001_a.sql": "-- a", "002_bad.sql": "-- bad" });
    const pool = fakePool({ tables: 2, failOn: new Set(["-- bad"]) });
    const opened = vi.fn(() => pool);
    const out: string[] = [];
    await migrateFromManifest(
      {
        name: "Test API",
        summary: "processed",
        database: { envPrefix: "APP", whenUnset: "fail", pool: opened },
        sources: [{ dir, prefix: "", transactional: false, tolerateExistingDb: true }],
      },
      { env: { APP_MIGRATOR_DATABASE_URL: URL_A }, out: (l) => out.push(l) },
    );
    expect(opened).toHaveBeenCalledWith(URL_A);
    expect(out[0]).toBe("[MIGRATE] Starting Test API migrations...");
    expect(out[out.length - 1]).toBe("[MIGRATE] Done. Processed 2 migration(s), 1 skipped (existing DB).");
    expect(out.join("\n")).not.toContain("pw-a");
    expect(out.join("\n")).not.toContain("db.internal");
    expect(pool.state.ended).toBe(1);

    const out2: string[] = [];
    await migrateFromManifest(
      { name: "kv", summary: "applied", database: { envPrefix: "APP", whenUnset: "fail", pool: () => fakePool() }, sources: [] },
      { env: { APP_DATABASE_URL: URL_A }, out: (l) => out2.push(l) },
    );
    expect(out2[out2.length - 1]).toBe("[MIGRATE] Done. Applied 0 new migration(s).");
  });

  it("the pool is closed even when a migration fails", async () => {
    const dir = sqlDir("app", { "001_bad.sql": "-- bad" });
    const pool = fakePool({ failOn: new Set(["-- bad"]) });
    await expect(
      migrateFromManifest(
        { name: "x", database: { whenUnset: "fail", pool: () => pool }, sources: [{ dir, prefix: "", transactional: true, tolerateExistingDb: false }] },
        { env: { DATABASE_URL: URL_A }, out: () => undefined },
      ),
    ).rejects.toThrow("001_bad.sql: boom");
    expect(pool.state.ended).toBe(1);
  });

  it("waitForDatabase retries a starting database until two good probes, and rethrows any other error", async () => {
    expect(isDatabaseStarting({ code: "57P03" })).toBe(true);
    expect(isDatabaseStarting({ code: "ECONNREFUSED" })).toBe(true);
    expect(isDatabaseStarting({ message: "Connection terminated unexpectedly" })).toBe(true);
    expect(isDatabaseStarting({ code: "42P01", message: "relation does not exist" })).toBe(false);

    let calls = 0;
    const probe = () =>
      ({
        query: async () => {
          calls += 1;
          if (calls === 1) throw Object.assign(new Error("the database system is starting up"), { code: "57P03" });
          return { rows: [] };
        },
        end: async () => undefined,
      }) as unknown as Pool;
    await waitForDatabase(probe, { intervalMs: 1 });
    expect(calls).toBe(3);

    const bad = () =>
      ({ query: async () => Promise.reject(Object.assign(new Error("permission denied"), { code: "42501" })), end: async () => undefined }) as unknown as Pool;
    await expect(waitForDatabase(bad, { intervalMs: 1 })).rejects.toThrow("permission denied");
  });

  it("with waitForDatabase the entry point probes before migrating", async () => {
    const pools: string[] = [];
    await migrateFromManifest(
      {
        name: "kv",
        database: {
          envPrefix: "KV",
          whenUnset: "fail",
          waitForDatabase: true,
          pool: (url) => {
            pools.push(String(url));
            return fakePool();
          },
        },
        sources: [],
      },
      { env: { KV_MIGRATOR_DATABASE_URL: URL_A }, out: () => undefined },
    );
    // two probe pools (two good probes), then the migrate pool
    expect(pools).toEqual([URL_A, URL_A, URL_A]);
  });
});
