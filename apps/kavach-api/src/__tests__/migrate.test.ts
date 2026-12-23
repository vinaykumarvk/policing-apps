// kavach DB build (LLD FR-004 §4.8, D-4.17 skeleton; TH-DB-READY kavach rule; CAV-B05 kavach; FR-015-tests TC-079,
// TC-073 kavach part and the "no runtime login owns anything" invariant). A second, empty database in the throwaway
// container is migrated twice by the real runner as kavach_migrator.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrationManifest } from "@puda/api-core";
import { KAVACH_SHARED_ALLOW_LIST, migrationManifest as kavachMigrations } from "../migration-manifest";

// The kavach migration order now lives in data (src/migration-manifest.ts) run by the api-core driver (ADR-006 P3 D-P3-4).
const runKavachMigrations = (pool: Parameters<typeof runMigrationManifest>[0], log: (m: string) => void) =>
  runMigrationManifest(pool, kavachMigrations, { log });
import { CONTAINER, PORT, poolFor, provisionEmptyKavachDb, REPO, type KavachTestDb } from "./db-env";
import { testDb } from "./helpers";

let fresh: KavachTestDb;
let firstLog: string[] = [];
let secondLog: string[] = [];
let first: Awaited<ReturnType<typeof runKavachMigrations>>;
let second: Awaited<ReturnType<typeof runKavachMigrations>>;

async function as(url: string, sql: string): Promise<{ ok: boolean; code?: string; message?: string; rows?: unknown[] }> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    await c.query("BEGIN");
    const r = await c.query(sql);
    return { ok: true, rows: r.rows };
  } catch (e) {
    const err = e as { code?: string; message: string };
    return { ok: false, code: err.code, message: err.message };
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    await c.end();
  }
}

beforeAll(async () => {
  const shared = testDb();
  fresh = await provisionEmptyKavachDb(shared.adminBase, `kv_mig_${Date.now().toString(36)}`, shared.passwords);
  const pool = poolFor(fresh.migratorUrl, 2);
  try {
    first = await runKavachMigrations(pool, (m) => firstLog.push(m));
    second = await runKavachMigrations(pool, (m) => secondLog.push(m));
  } finally {
    await pool.end();
  }
});
afterAll(() => {
  firstLog = [];
  secondLog = [];
});

describe("migrate order and allow-list (FR-004 §4.8, P09 'migrations')", () => {
  it("first run applies shared allow-list → 001 kavach schema → ai-signoff 001 + 003 → 002 post-signoff, in that order", () => {
    expect(first.applied).toEqual([
      "shared/002_connector_dead_letter.sql",
      "shared/010_nl_assistant.sql",
      "shared/011_prediction_log_route.sql",
      "001_kavach_schema.sql",
      "ai-signoff/001_ai_signoff.sql",
      "ai-signoff/003_runtime_grants.sql",
      "002_post_signoff.sql",
      "004_query_fr004.sql", // FR-004 (P13): history keyset index
      "006_image_fr006.sql", // FR-006 (P14): image_upload.uploader_scope_paths + indexes (amendment A-1)
      "007_rehearsal_fr007.sql", // FR-007 §2 (P19): rehearsal run header + result provenance (amendment A-1; idempotent over 001)
      "009_station_scope.sql", // FR-009 (P10): kavach app migrations 0NN >= 002, sorted
      "010_analytics_fr010.sql", // FR-010 §3.2 (P15): analytics objects (idempotent over 001/002)
      "011_map_dashboards_fr011.sql", // FR-011 §3.2 (P16): map / dashboard objects (idempotent over 001)
      "012_runtime_roles_fr012.sql", // FR-012 §3.3 (P11): kavach runtime group roles + CAV-B09 grant split
      "013_evaluation_fr013.sql", // FR-013 §3.2 (P17): evaluation objects + complete_evaluation_run (idempotent over 001)
      "014_recommendations_fr014.sql", // FR-014 §3.2 (P18): issue guard with the shift-end check (CAV-B10) + indexes (idempotent over 002)
      "015_shared_auth_state_ppb002.sql", // PPB-002 (AM-PPB002): logout deny-list + shared rate-limit counters
      "016_drop_session_revocation.sql", // ADR-006 P1-09 (D-P1-6): drops the 015 deny-list; rate-limit counters kept
      "017_event_consumed_p4.sql", // ADR-006 P4-02 (D-P4-2): kavach.event_consumed + copy of the consumed_event keys
      "018_event_outbox_p4.sql", // ADR-006 P4-04 (D-P4-4): kavach.event_outbox (audit.event.v1)
      "019_outbox_trace_context.sql", // ADR-006 P7-02 (D-P7-2): kavach.event_outbox.trace_context (nullable jsonb)
    ]);
  });

  it("second run applies nothing; BOTH runs log 001_config_governance and 005_idempotency_cache as skipped-by-allow-list", () => {
    expect(second.applied).toEqual([]);
    for (const log of [firstLog, secondLog]) {
      expect(log.some((l) => l.includes("Skipped (allow-list): shared/001_config_governance.sql"))).toBe(true);
      expect(log.some((l) => l.includes("Skipped (allow-list): shared/005_idempotency_cache.sql"))).toBe(true);
      expect(log.some((l) => l.includes("Re-applied: grants.sql"))).toBe(true);
    }
    expect(second.skippedByAllowList).toEqual(["shared/001_config_governance.sql", "shared/005_idempotency_cache.sql"]);
    expect(KAVACH_SHARED_ALLOW_LIST).toEqual(["002_connector_dead_letter.sql", "010_nl_assistant.sql", "011_prediction_log_route.sql"]);
  });

  it("001/002 are byte copies of the data-model files; grants.sql = schema-roles.sql 'gate runtime' + 'kavach runtime'", () => {
    const dm = (f: string) => readFileSync(resolve(REPO, "docs/spec/ap-kavach/data-model", f));
    const own = (f: string) => readFileSync(resolve(REPO, "apps/kavach-api", f));
    expect(own("migrations/001_kavach_schema.sql").equals(dm("schema-kavach.sql"))).toBe(true);
    expect(own("migrations/002_post_signoff.sql").equals(dm("schema-kavach-post-signoff.sql"))).toBe(true);
    const roles = dm("schema-roles.sql").toString("utf8").split("\n");
    const start = (name: string) => roles.findIndex((l) => l.startsWith("-- ═") && l.includes(` ${name} (`));
    const gate = roles.slice(start("gate runtime"), start("domain runtime"));
    const kavach = roles.slice(start("kavach runtime"), start("cctns_sim runtime"));
    expect(own("migrations-grants/grants.sql").toString("utf8")).toBe([...gate, ...kavach].join("\n") + "\n");
  });
});

describe("CAV-B05 kavach logins (FR-015 WP-6)", () => {
  it("TC-079: kavach_api has no privilege on analytics.risk_score (42501); kavach_worker can read it", async () => {
    const api = await as(fresh.apiUrl, "SELECT 1 FROM analytics.risk_score LIMIT 1");
    expect(api.ok).toBe(false);
    expect(api.code).toBe("42501");
    const worker = await as(fresh.workerUrl, "SELECT count(*) FROM analytics.risk_score");
    expect(worker.ok).toBe(true);
    const priv = await as(fresh.apiUrl, "SELECT has_table_privilege('analytics.risk_score', 'SELECT') AS s");
    expect(priv.rows).toEqual([{ s: false }]);
  });

  it("TC-073 (kavach): audit_event is append-only — runtime logins 42501, the owner AUDIT_APPEND_ONLY", async () => {
    for (const url of [fresh.apiUrl, fresh.workerUrl]) {
      const upd = await as(url, "UPDATE kavach.audit_event SET action = 'x'");
      expect(upd.code).toBe("42501");
      const del = await as(url, "DELETE FROM kavach.audit_event");
      expect(del.code).toBe("42501");
      const ins = await as(
        url,
        "INSERT INTO kavach.audit_event (actor_user_id, action, resource, outcome) VALUES ('t', 'test.probe', 'probe', 'ALLOWED') RETURNING audit_id",
      );
      expect(ins.ok).toBe(true);
    }
    // the owner may insert, but the trigger refuses any UPDATE (rolled back: the probe leaves no row)
    const owner = await as(
      fresh.migratorUrl,
      "INSERT INTO kavach.audit_event (actor_user_id, action, resource, outcome) VALUES ('t','x','y','ALLOWED'); UPDATE kavach.audit_event SET action = 'z'",
    );
    expect(owner.ok).toBe(false);
    expect(owner.message).toContain("AUDIT_APPEND_ONLY");
  });

  it("no runtime login owns anything, is superuser, or holds TRUNCATE/TRIGGER/REFERENCES/CREATE", async () => {
    for (const login of ["kavach_api", "kavach_worker", "kavach_analytics"]) {
      const r = await as(
        fresh.migratorUrl,
        `SELECT r.rolsuper AS super,
           (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relowner = r.oid AND n.nspname NOT IN ('pg_catalog','information_schema')) AS owned,
           (SELECT count(*)::int FROM information_schema.table_privileges tp
             WHERE tp.grantee IN (SELECT b.rolname FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid WHERE m.member = r.oid
                                  UNION SELECT r.rolname)
               AND tp.privilege_type IN ('TRUNCATE','TRIGGER','REFERENCES')
               AND tp.table_schema IN ('public','kavach','analytics')) AS dangerous,
           has_schema_privilege(r.rolname, 'public', 'CREATE') OR has_schema_privilege(r.rolname, 'kavach', 'CREATE')
             OR has_schema_privilege(r.rolname, 'analytics', 'CREATE') AS can_create
         FROM pg_roles r WHERE r.rolname = '${login}'`,
      );
      expect(r.rows, login).toEqual([{ super: false, owned: 0, dangerous: 0, can_create: false }]);
    }
  });

  it("the shared test database (globalSetup) was built the same way: migrations recorded as the migrator", async () => {
    const shared = testDb();
    const r = await as(shared.migratorUrl, "SELECT count(*)::int AS n FROM _migrations");
    expect(r.rows).toEqual([{ n: 21 }]); // + 019_outbox_trace_context.sql (ADR-006 P7-02) // + 018_event_outbox_p4.sql (ADR-006 P4-04) // + 017_event_consumed_p4.sql (ADR-006 P4-02) // + 016_drop_session_revocation.sql (ADR-006 P1-09) // + 015_shared_auth_state_ppb002.sql (PPB-002) // + 004_query_fr004.sql (FR-004, P13), 006_image_fr006.sql (FR-006, P14), 007_rehearsal_fr007.sql (FR-007, P19), 009_station_scope.sql (FR-009, P10), 010_analytics_fr010.sql (FR-010, P15), 011_map_dashboards_fr011.sql (FR-011, P16), 012_runtime_roles_fr012.sql (FR-012, P11), 013_evaluation_fr013.sql (FR-013, P17), 014_recommendations_fr014.sql (FR-014, P18)
  });
});

// AM-CLOUDSQL-NOTSDB (2026-12-08): the kavach DB is stock PostgreSQL 15 (Cloud SQL) — no TimescaleDB. Plain tables with
// btree time indexes replace the hypertables; date_bin('7 days', ts, Monday 2000-01-03 UTC) replaces time_bucket('7 days',
// ts). Expected week starts below are the time_bucket('7 days', …) results from TimescaleDB 2.29.2 (run 2026-12-08:
// 647 080 instants 1970–2050 in UTC, Asia/Kolkata and America/New_York sessions, 0 differences from date_bin).
describe("AM-CLOUDSQL-NOTSDB stock PostgreSQL 15 (Cloud SQL)", () => {
  async function inTx<T>(url: string, fn: (c: Client) => Promise<T>): Promise<T> {
    const c = new Client({ connectionString: url });
    await c.connect();
    try {
      await c.query("BEGIN");
      return await fn(c);
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      await c.end();
    }
  }

  it("server is PostgreSQL 15 with only Cloud SQL-supported extensions (ltree, postgis, vector); timescaledb not even available", async () => { // check-no-timescale: allow
    await inTx(fresh.migratorUrl, async (c) => {
      expect((await c.query("SELECT current_setting('server_version_num')::int / 10000 AS major")).rows).toEqual([{ major: 15 }]);
      expect((await c.query("SELECT extname FROM pg_extension ORDER BY 1")).rows.map((r) => r.extname)).toEqual(["ltree", "plpgsql", "postgis", "vector"]);
      expect((await c.query("SELECT name FROM pg_available_extensions WHERE name = 'timescaledb'")).rows).toEqual([]); // check-no-timescale: allow
      expect((await c.query("SELECT to_regnamespace('_timescaledb_catalog') IS NULL AS absent")).rows).toEqual([{ absent: true }]); // check-no-timescale: allow
    });
  });

  it("fir_event / fir_accused_event are plain tables: natural primary keys, no inheritance children, btree index on registered_at_utc", async () => {
    await inTx(fresh.migratorUrl, async (c) => {
      const r = await c.query(
        `SELECT c.relname, c.relkind,
                (SELECT count(*)::int FROM pg_inherits i WHERE i.inhparent = c.oid) AS children,
                (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM pg_index x
                   CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
                  WHERE x.indrelid = c.oid AND x.indisprimary) AS pk,
                EXISTS (SELECT 1 FROM pg_index x JOIN pg_class ic ON ic.oid = x.indexrelid JOIN pg_am am ON am.oid = ic.relam
                         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = x.indkey[0]
                        WHERE x.indrelid = c.oid AND am.amname = 'btree' AND a.attname = 'registered_at_utc') AS time_index
           FROM pg_class c WHERE c.oid IN ('analytics.fir_event'::regclass, 'analytics.fir_accused_event'::regclass) ORDER BY c.relname`,
      );
      expect(r.rows).toEqual([
        { relname: "fir_accused_event", relkind: "r", children: 0, pk: ["fir_id", "record_version", "person_ref"], time_index: true },
        { relname: "fir_event", relkind: "r", children: 0, pk: ["fir_id", "record_version"], time_index: true },
      ]);
    });
  });

  it("mv_weekly_counts week_start = the former 7-day time buckets (Monday 00:00 UTC weeks, origin 2000-01-03) on known dates", async () => {
    const cases: Array<[string, string]> = [
      ["2000-01-03T00:00:00Z", "2000-01-03T00:00:00.000Z"], // the origin itself
      ["2000-01-09T23:59:59Z", "2000-01-03T00:00:00.000Z"],
      ["1999-12-31T12:00:00Z", "1999-12-27T00:00:00.000Z"], // before the origin
      ["2024-02-29T10:00:00Z", "2024-02-26T00:00:00.000Z"],
      ["2026-12-07T18:29:59Z", "2026-12-07T00:00:00.000Z"],
      ["2026-12-08T00:00:00+05:30", "2026-12-07T00:00:00.000Z"], // offset input, UTC bucket
      ["2026-12-06T23:59:59Z", "2026-11-30T00:00:00.000Z"],
    ];
    await inTx(fresh.migratorUrl, async (c) => {
      await c.query("SET LOCAL TIME ZONE 'Asia/Kolkata'"); // session zone must not move the bucket
      for (const [i, [at]] of cases.entries()) {
        await c.query(
          `INSERT INTO analytics.fir_event (fir_id, record_version, registered_at_utc, ps_cd, node_path, crime_head_cd, geo_precision)
           VALUES ($1, 1, $2, 'PS1', $3::ltree, $4, 'NONE')`,
          [9_000_000 + i, at, `ap.d${i}.s1`, `H${i}`],
        );
      }
      await c.query("REFRESH MATERIALIZED VIEW analytics.mv_weekly_counts");
      const got = await c.query<{ crime_head_cd: string; week_start: Date; fir_count: string }>(
        "SELECT crime_head_cd, week_start, fir_count FROM analytics.mv_weekly_counts ORDER BY crime_head_cd",
      );
      expect(got.rows.map((r) => [r.crime_head_cd, r.week_start.toISOString(), Number(r.fir_count)])).toEqual(
        cases.map(([, want], i) => [`H${i}`, want, 1]),
      );
      // the natural key is (fir_id, record_version): the same version cannot be stored twice under another timestamp
      const dup = await c
        .query("SAVEPOINT s; INSERT INTO analytics.fir_event (fir_id, record_version, registered_at_utc, ps_cd, node_path, crime_head_cd, geo_precision) VALUES (9000000, 1, now(), 'PS1', 'ap.d0.s1', 'H0', 'NONE')")
        .then(() => "inserted", (e: { code?: string }) => e.code);
      expect(dup).toBe("23505");
    });
  });
});

// AM-CLOUDSQL-NOTSDB: Cloud SQL gives no true superuser — its admin (`postgres`, cloudsqlsuperuser) is CREATEROLE CREATEDB
// only. Emulated here: a NOSUPERUSER CREATEROLE CREATEDB admin creates the database and schemas and runs the DBA bootstrap
// (deploy/db-roles/bootstrap.sql); the extensions are created by the local superuser and their public objects handed to
// the admin, as Cloud SQL's admin would own them. Then the real runner migrates twice as kavach_migrator.
describe("AM-CLOUDSQL-NOTSDB: DBA bootstrap + migrations under the Cloud SQL privilege model (no superuser)", () => {
  it("bootstrap.sql as a NOSUPERUSER CREATEROLE CREATEDB admin, then migrate x2 as kavach_migrator: all objects owned by the migrator", async () => {
    const shared = testDb();
    const tag = randomBytes(4).toString("hex");
    const admin = `kv_csql_${tag}`;
    const db = `kv_csql_db_${tag}`;
    const adminPw = randomBytes(18).toString("hex");
    const su = async (database: string, sql: string) => {
      const c = new Client({ connectionString: `${shared.adminBase}/${database}` });
      await c.connect();
      try {
        return await c.query(sql);
      } finally {
        await c.end();
      }
    };
    const asAdmin = async (database: string, sql: string) => {
      const c = new Client({ connectionString: `postgres://${admin}:${adminPw}@127.0.0.1:${PORT}/${database}` });
      await c.connect();
      try {
        return await c.query(sql);
      } finally {
        await c.end();
      }
    };
    try {
      await su("postgres", `CREATE ROLE ${admin} LOGIN NOSUPERUSER CREATEROLE CREATEDB PASSWORD '${adminPw}'`);
      await asAdmin("postgres", `CREATE DATABASE ${db}`);
      await su(db, "CREATE EXTENSION ltree; CREATE EXTENSION postgis; CREATE EXTENSION vector");
      await su(db, `ALTER TABLE public.spatial_ref_sys OWNER TO ${admin}; ALTER VIEW public.geography_columns OWNER TO ${admin};
                    ALTER VIEW public.geometry_columns OWNER TO ${admin}`);
      await asAdmin(db, "CREATE SCHEMA kavach; CREATE SCHEMA analytics");
      const bootstrap = readFileSync(resolve(REPO, "deploy/db-roles/bootstrap.sql"), "utf8");
      for (let run = 0; run < 2; run++) {
        execFileSync("docker", ["exec", "-i", CONTAINER, "psql", "-U", admin, "-d", db, "-X", "-q", "-v", "ON_ERROR_STOP=1",
          "-v", `db=${db}`, "-v", "migrator=kavach_migrator", "-v", "logins=kavach_api,kavach_worker,kavach_analytics",
          "-v", "schemas=public,kavach,analytics", "-v", `migrator_password=${shared.passwords.migrator}`,
          "-v", `login_password=${shared.passwords.login}`, "-f", "-"], { input: bootstrap, stdio: ["pipe", "pipe", "pipe"] });
      }
      expect((await asAdmin(db, "SELECT rolsuper FROM pg_roles WHERE rolname = current_user")).rows).toEqual([{ rolsuper: false }]);
      await asAdmin("postgres", `GRANT CONNECT ON DATABASE ${db} TO kavach_api, kavach_worker, kavach_analytics`);
      const url = `postgres://kavach_migrator:${shared.passwords.migrator}@127.0.0.1:${PORT}/${db}`;
      const pool = poolFor(url, 2);
      try {
        const a = await runKavachMigrations(pool, () => undefined);
        expect(a.applied).toEqual(first.applied);
        expect((await runKavachMigrations(pool, () => undefined)).applied).toEqual([]);
      } finally {
        await pool.end();
      }
      const owners = await su(db, `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                                     WHERE n.nspname IN ('kavach','analytics') AND pg_get_userbyid(c.relowner) <> 'kavach_migrator'`);
      expect(owners.rows).toEqual([{ n: 0 }]);
      expect((await su("postgres", `SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = '${db}'`)).rows).toEqual([{ owner: "kavach_migrator" }]);
    } finally {
      await su("postgres", `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => undefined);
      await su("postgres", `REVOKE kavach_migrator FROM ${admin}`).catch(() => undefined);
      await su("postgres", `DROP OWNED BY ${admin}; DROP ROLE IF EXISTS ${admin}`).catch(() => undefined);
    }
  }, 120_000);
});
