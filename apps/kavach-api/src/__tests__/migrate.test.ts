// kavach DB build (LLD FR-004 §4.8, D-4.17 skeleton; TH-DB-READY kavach rule; CAV-B05 kavach; FR-015-tests TC-079,
// TC-073 kavach part and the "no runtime login owns anything" invariant). A second, empty database in the throwaway
// container is migrated twice by the real runner as kavach_migrator.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KAVACH_SHARED_ALLOW_LIST, runKavachMigrations } from "../migrate-runner";
import { poolFor, provisionEmptyKavachDb, REPO, type KavachTestDb } from "./db-env";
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
    expect(r.rows).toEqual([{ n: 18 }]); // + 016_drop_session_revocation.sql (ADR-006 P1-09) // + 015_shared_auth_state_ppb002.sql (PPB-002) // + 004_query_fr004.sql (FR-004, P13), 006_image_fr006.sql (FR-006, P14), 007_rehearsal_fr007.sql (FR-007, P19), 009_station_scope.sql (FR-009, P10), 010_analytics_fr010.sql (FR-010, P15), 011_map_dashboards_fr011.sql (FR-011, P16), 012_runtime_roles_fr012.sql (FR-012, P11), 013_evaluation_fr013.sql (FR-013, P17), 014_recommendations_fr014.sql (FR-014, P18)
  });
});
