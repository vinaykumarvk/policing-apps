// LLD FR-007 §5 bundle-init — TC-007-06 (databases + extensions, idempotent), TC-007-07 (least-privilege logins),
// TC-007-08 (password rotation), TC-007-09 (alt phase: cctns_alt discovery sees only fixture_cctns_alt), plus the
// AC-007-2 oracle check that the committed ALT_SCHEMA expected rows equal the fixture's results.
// Real throwaway kavach-db:pg15 container (TH-DB-READY, test-global-setup): this file creates its OWN databases and
// logins with a random prefix, so the shared test database is untouched. The kavach migrator is the canonical
// kavach_migrator (migrations-grants/grants.sql hands ownership to that name); every runtime login is unique.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loginOf, phaseAlt, phaseDatabases, phaseLogins, withDatabase, assertConsistentLogins, type BundleUrls, type SuperuserConnect } from "../../scripts/bundle-init";
import { computeExpected } from "../../scripts/rehearsal";
import { readSetFile } from "../rehearsal/run-files";
import { runMigrationManifest } from "@puda/api-core";
import { migrationManifest as kavachMigrations } from "../migration-manifest";
import { discover } from "../query/dictionary";
import { PORT, REPO } from "./db-env";
import { testDb } from "./helpers";

const P = `bi${randomBytes(3).toString("hex")}`;
const pw = () => randomBytes(12).toString("hex");
const host = `127.0.0.1:${PORT}`;
const url = (user: string, password: string, db: string) => `postgres://${user}:${password}@${host}/${db}`;

let su: SuperuserConnect;
let urls: BundleUrls;
let adminBase: string;
const db = { sim: `${P}_cctns_sim`, kav: `${P}_kavach`, plat: `${P}_platform` };
const alt = `${P}_cctns_alt`;
const queryPw = pw();
const quiet = () => undefined;

async function suQuery<T = Record<string, unknown>>(database: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await su(database);
  try {
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.end();
  }
}

async function canLogin(u: string): Promise<boolean> {
  const c = new Client({ connectionString: u });
  try {
    await c.connect();
    await c.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await c.end().catch(() => undefined);
  }
}

beforeAll(async () => {
  const t = testDb();
  adminBase = t.adminBase;
  su = async (database) => {
    const c = new Client({ connectionString: `${adminBase}/${database}` });
    await c.connect();
    return c;
  };
  const kavMigratorPw = new URL(t.migratorUrl).password;
  urls = {
    simMigrator: url(`${P}_sim_migrator`, pw(), db.sim),
    kavachMigrator: url("kavach_migrator", kavMigratorPw, db.kav),
    platform: url(`${P}_platform_app`, pw(), db.plat),
    simApi: url(`${P}_sim_api`, pw(), db.sim),
    query: url(`${P}_kavach_api`, queryPw, db.sim),
    truth: url(`${P}_analytics`, "same-login-pw-1", db.sim),
    kavachApi: url(`${P}_kavach_api`, queryPw, db.kav),
    kavachWorker: url(`${P}_worker`, pw(), db.kav),
    analytics: url(`${P}_analytics`, "same-login-pw-1", db.kav),
    martin: url(`${P}_martin`, pw(), db.kav),
  };
}, 120_000);

afterAll(async () => {
  if (!su) return;
  for (const d of [alt, db.sim, db.kav, db.plat]) {
    await suQuery("postgres", `DROP DATABASE IF EXISTS ${d} WITH (FORCE)`).catch(() => undefined);
  }
});

describe("bundle-init URL parsing (LLD FR-007 §5)", () => {
  it("parses login, password (percent-decoded) and database; replaces the database keeping the query string", () => {
    const l = loginOf("postgres://kavach_api:p%40ss%2Fw0rd@kavach-db:5432/kavach?sslmode=verify-full");
    expect(l).toMatchObject({ user: "kavach_api", password: "p@ss/w0rd", database: "kavach", host: "kavach-db", port: 5432 });
    expect(withDatabase("postgres://u:p@h:5432/cctns_sim?sslmode=verify-full", "cctns_alt")).toBe("postgres://u:p@h:5432/cctns_alt?sslmode=verify-full");
    expect(() => loginOf("postgres://Bad-Name:x@h/db")).toThrow(/login name/);
    expect(() => loginOf("postgres://u@h/db")).toThrow(/needs user, password and database/);
  });
  it("refuses one login carrying two passwords across URLs (roles are cluster-wide)", () => {
    expect(() => assertConsistentLogins({ simMigrator: "postgres://m:a@h/s", kavachMigrator: "postgres://k:b@h/k", platform: "postgres://p:c@h/p",
      query: "postgres://kavach_api:x@h/s", kavachApi: "postgres://kavach_api:y@h/k" })).toThrow(/different passwords/);
  });
});

describe("bundle-init phases on a real server (TC-007-06..09)", () => {
  it("TC-007-06: --phase databases creates the three databases with owners from the URLs and the extensions; a second run is a no-op", async () => {
    await phaseDatabases(su, urls, quiet);
    await phaseDatabases(su, urls, quiet); // idempotent
    const owners = await suQuery<{ datname: string; owner: string }>("postgres",
      "SELECT datname, pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = ANY($1) ORDER BY datname", [[db.sim, db.kav, db.plat]]);
    expect(owners).toEqual([
      { datname: db.sim, owner: `${P}_sim_migrator` },
      { datname: db.kav, owner: "kavach_migrator" },
      { datname: db.plat, owner: `${P}_platform_app` },
    ].sort((a, b) => a.datname.localeCompare(b.datname)));
    const kExt = (await suQuery<{ extname: string }>(db.kav, "SELECT extname FROM pg_extension ORDER BY 1")).map((r) => r.extname);
    // AM-CLOUDSQL-NOTSDB: stock PostgreSQL extensions only (Cloud SQL for PostgreSQL 15) — no timescaledb
    expect(kExt).toEqual(["ltree", "plpgsql", "postgis", "vector"]);
    expect(await suQuery(db.kav, "SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb'")).toEqual([]); // check-no-timescale: allow
    expect((await suQuery<{ extname: string }>(db.sim, "SELECT extname FROM pg_extension")).map((r) => r.extname)).toContain("ltree");
    expect((await suQuery<{ extname: string }>(db.plat, "SELECT extname FROM pg_extension")).map((r) => r.extname)).toContain("vector");
    const roles = await suQuery<{ rolname: string; rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean }>("postgres",
      "SELECT rolname, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = ANY($1)", [[`${P}_sim_migrator`, `${P}_platform_app`]]);
    expect(roles.every((r) => !r.rolsuper && !r.rolcreaterole && !r.rolcreatedb)).toBe(true);
  }, 120_000);

  it("TC-007-07: after the simulator + kavach migrations, --phase logins grants exactly the LLD groups; no runtime login owns a table", async () => {
    // simulator schema as its migrator (FR-002 migrate equivalent: data-model/schema-cctns-sim.sql)
    const sim = new Client({ connectionString: urls.simMigrator });
    await sim.connect();
    try {
      await sim.query(readFileSync(resolve(REPO, "docs/spec/ap-kavach/data-model/schema-cctns-sim.sql"), "utf8"));
    } finally {
      await sim.end();
    }
    const kp = new Pool({ connectionString: urls.kavachMigrator, max: 2 });
    try {
      await runMigrationManifest(kp, kavachMigrations, { log: () => undefined });
    } finally {
      await kp.end();
    }
    const bootstrap = readFileSync(resolve(REPO, "apps/kavach-api/scripts/bootstrap-roles.sql"), "utf8");
    await phaseLogins(su, urls, bootstrap, quiet, (u) => new Client({ connectionString: u }));
    const groupsOf = async (login: string) => (await suQuery<{ g: string }>("postgres",
      `SELECT g.rolname AS g FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
        WHERE u.rolname = $1 ORDER BY 1`, [login])).map((r) => r.g);
    const simGroups = ["cctns_writer", "kavach_query", "kavach_scope_binder", "kavach_eval"];
    expect((await groupsOf(`${P}_kavach_api`)).filter((g) => simGroups.includes(g))).toEqual(["kavach_query", "kavach_scope_binder"]);
    expect(await groupsOf(`${P}_kavach_api`)).toContain("kavach_api_runtime");
    expect(await groupsOf(`${P}_sim_api`)).toEqual(["cctns_writer"]);
    expect(await groupsOf(`${P}_worker`)).toEqual(["kavach_worker_runtime"]);
    expect((await groupsOf(`${P}_analytics`)).sort()).toEqual(["kavach_analytics_runtime", "kavach_eval"]);
    expect(await groupsOf(`${P}_martin`)).toEqual(["martin_rt"]);
    for (const login of [`${P}_kavach_api`, `${P}_worker`, `${P}_analytics`, `${P}_martin`]) {
      const owned = await suQuery<{ n: number }>(db.kav, "SELECT count(*)::int AS n FROM pg_tables WHERE tableowner = $1", [login]);
      expect(owned[0].n, `${login} owns tables in ${db.kav}`).toBe(0);
    }
    const simOwned = await suQuery<{ n: number }>(db.sim, "SELECT count(*)::int AS n FROM pg_tables WHERE tableowner = ANY($1)", [[`${P}_sim_api`, `${P}_kavach_api`, `${P}_analytics`]]);
    expect(simOwned[0].n).toBe(0);
    // martin_rt reads analytics.area_boundary only
    const m = new Client({ connectionString: urls.martin! });
    await m.connect();
    try {
      await m.query("SELECT count(*) FROM analytics.area_boundary");
      await expect(m.query("SELECT count(*) FROM kavach.query_log")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await m.end();
    }
    expect(await canLogin(urls.kavachApi!)).toBe(true);
    expect(await canLogin(urls.query!)).toBe(true);
  }, 240_000);

  it("TC-007-08: changing a URL password and re-running --phase logins rotates the role password", async () => {
    const before = urls.kavachWorker!;
    const rotated = url(`${P}_worker`, pw(), db.kav);
    urls = { ...urls, kavachWorker: rotated };
    const bootstrap = readFileSync(resolve(REPO, "apps/kavach-api/scripts/bootstrap-roles.sql"), "utf8");
    await phaseLogins(su, urls, bootstrap, quiet, (u) => new Client({ connectionString: u }));
    expect(await canLogin(rotated)).toBe(true);
    expect(await canLogin(before)).toBe(false);
  }, 120_000);

  it("TC-007-09: --phase alt builds cctns_alt; as the query login discovery returns schemas [fixture_cctns_alt] only; the alt URL keeps the login", async () => {
    const schema = readFileSync(resolve(REPO, "docs/spec/ap-kavach/data-model/schema-cctns-sim.sql"), "utf8");
    const fixture = readFileSync(resolve(REPO, "docs/tests/fixtures/fixture_cctns_alt.sql"), "utf8");
    const altUrl = await phaseAlt(su, urls, { schema, fixture }, alt, quiet, (u) => new Client({ connectionString: u }));
    await phaseAlt(su, urls, { schema, fixture }, alt, quiet, (u) => new Client({ connectionString: u })); // idempotent
    expect(loginOf(altUrl)).toMatchObject({ user: `${P}_kavach_api`, password: queryPw, database: alt });
    const pool = new Pool({ connectionString: altUrl, max: 2 });
    try {
      const { tables, problems } = await discover(pool);
      expect(problems).toEqual([]);
      expect([...new Set(tables.map((t) => t.schema))]).toEqual(["fixture_cctns_alt"]);
      expect(tables.map((t) => t.name).sort()).toEqual(["case_party", "case_register", "custody_event", "offence_class", "party", "unit_master"]);
      // AC-007-2 oracle: the committed ALT_SCHEMA expected rows are exactly what the fixture returns under scope ["ap"]
      const set = readSetFile(resolve(REPO, "apps/kavach-api/eval/sets/alt-schema.v1.json"));
      const computed = await computeExpected(pool, set);
      for (const [i, it] of set.items.entries()) {
        expect(it.expected?.rows, `${it.id}: expected rows not frozen in alt-schema.v1.json`).toBeDefined();
        expect(computed.items[i].expected?.columns, it.id).toEqual(it.expected?.columns);
        expect(JSON.parse(JSON.stringify(computed.items[i].expected?.rows)), it.id).toEqual(it.expected?.rows);
      }
      // the fixture is ≥ 500 cases in ≥ 3 districts (LLD FR-007 §7.6), visible under scope ap through RLS
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SET LOCAL ROLE kavach_query");
        await expect(c.query("SELECT count(*) FROM fixture_cctns_alt.case_register")).resolves.toMatchObject({ rows: [{ count: "0" }] }); // no scope bound → RLS hides every row
        await c.query("ROLLBACK");
      } finally {
        c.release();
      }
    } finally {
      await pool.end();
    }
    const n = await suQuery<{ cases: number; districts: number }>(alt,
      "SELECT count(*)::int AS cases, count(DISTINCT u.district_label)::int AS districts FROM fixture_cctns_alt.case_register c JOIN fixture_cctns_alt.unit_master u USING (unit_code)");
    expect(n[0].cases).toBeGreaterThanOrEqual(500);
    expect(n[0].districts).toBeGreaterThanOrEqual(3);
  }, 240_000);
});
