/**
 * DB-level cases for the gate DDL and the CAV-B05 role split on the domain databases (phase P02).
 *
 *   LLD FR-015-tests.md  "Database roles (WP-6)"  TC-070..TC-073, TC-076, TC-078
 *                        (TC-074 and the ai_output_use clause of TC-053 moved to P12, AM-P02-B:
 *                         ai-output-use.p12-pending.ts, not collected in P02)
 *                        (TC-075 = the app suites as the runtime login; TC-077 = startup guard, P05; TC-079 = kavach, P09)
 *   LLD FR-012-tests.md  TC-020 (immutability), TC-035 (type audit append-only), TC-053 (runtime has no destructive privilege)
 *   acceptance           AT-FR015-21 (audit trail append-only for the app role)
 *   SQL invariants       FR-015-tests.md "SQL invariant queries (must return 0)"
 *
 * Every case runs in one transaction that is ROLLED BACK: deploy/db-roles/bootstrap.sql as the DBA (psql \gexec
 * emulated statement by statement, psql variables substituted as literals), grants.sql re-applied, then
 * SET LOCAL ROLE to the runtime login (<prefix>_api) or the migrator; each probe statement runs under a SAVEPOINT.
 */
import { describe, it, expect, inject } from "vitest";
import { readFileSync } from "fs";
import path from "path";
import pg from "pg";
import type { AppDb } from "../test-global-setup";
import { gateCases } from "./db-gate-cases";
import { REPO_ROOT, attempt, asRuntime, auditTable, bootstrapVars, expectCode, expectDenied, grantsSql, inBootstrappedTx, raiseOutput, runBootstrap, signOff } from "./db-helpers";

const dbs = inject("gateDbs");

function appCases(a: AppDb): void {
  const READY = a.ready;
  const api = `${a.rolePrefix}_api`;
  const migrator = `${a.rolePrefix}_migrator`;
  const group = `${a.rolePrefix}_runtime`;

  describe(`${a.db}: CAV-B05 role split (FR-015 WP-6)`, () => {
    it.skipIf(!READY)("TC-070 bootstrap.sql twice: no error; every non-extension object in public owned by the migrator", async () => {
      const c = new pg.Client({ connectionString: a.url });
      await c.connect();
      try {
        await c.query("BEGIN");
        const vars = bootstrapVars(a);
        await runBootstrap(c, vars);
        await runBootstrap(c, vars);
        const rel = await c.query(
          `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S') AND pg_get_userbyid(c.relowner) <> $1
              AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('e','a','i'))`,
          [migrator],
        );
        expect(rel.rows.map((r) => r.relname)).toEqual([]);
        const fn = await c.query(
          `SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND pg_get_userbyid(p.proowner) <> $1
              AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`,
          [migrator],
        );
        expect(fn.rows.map((r) => r.f)).toEqual([]);
        const logins = await c.query(
          `SELECT rolname, rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolinherit FROM pg_roles
            WHERE rolname = ANY($1) ORDER BY rolname`,
          [[migrator, api, `${a.rolePrefix}_worker`]],
        );
        expect(logins.rows).toEqual(
          [api, migrator, `${a.rolePrefix}_worker`].sort().map((rolname) => ({
            rolname, rolcanlogin: true, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolinherit: true,
          })),
        );
      } finally {
        await c.query("ROLLBACK").catch(() => undefined);
        await c.end();
      }
    });

    it.skipIf(!READY)(`grants.sql joins ${api} to ${group} and ai_signoff_runtime; the login is not a superuser`, async () => {
      await asRuntime(a, async (c) => {
        const r = await c.query(
          `SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su,
                  pg_has_role(current_user, $1, 'USAGE') AS grp, pg_has_role(current_user, 'ai_signoff_runtime', 'USAGE') AS gate`,
          [group],
        );
        expect(r.rows[0]).toEqual({ u: api, su: false, grp: true, gate: true });
      });
    });

    it.skipIf(!READY)("migrate job as the migrator (FR-015 WP-6 Runners): 003 and grants.sql re-applied as <prefix>_migrator succeed", async () => {
      await inBootstrappedTx(a, async (c) => {
        await c.query(`SET LOCAL ROLE ${migrator}`);
        const m003 = await attempt(c, readFileSync(path.join(REPO_ROOT, "packages/ai-signoff/migrations/003_runtime_grants.sql"), "utf8"));
        expect(m003.ok, `003_runtime_grants.sql as ${migrator}: ${m003.message}`).toBe(true);
        const g = await attempt(c, grantsSql(a));
        expect(g.ok, `grants.sql as ${migrator}: ${g.message}`).toBe(true);
      });
    });

    it.skipIf(!READY)("SQL invariants (FR-015-tests): runtime owns nothing, no TRUNCATE/TRIGGER/REFERENCES, no audit UPDATE/DELETE, no CREATE", async () => {
      await asRuntime(a, async (c) => {
        const owned = await c.query(
          `SELECT count(*)::int AS n FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE r.rolname = current_user AND n.nspname NOT IN ('pg_catalog','information_schema')`,
        );
        expect(owned.rows[0].n).toBe(0);
        const destructive = await c.query(
          `SELECT count(*)::int AS n FROM information_schema.role_table_grants
            WHERE grantee IN (current_user, $1, 'ai_signoff_runtime') AND privilege_type IN ('TRUNCATE','TRIGGER','REFERENCES')`,
          [group],
        );
        expect(destructive.rows[0].n).toBe(0);
        const audit = await c.query(
          `SELECT count(*)::int AS n FROM information_schema.role_table_grants
            WHERE grantee IN (current_user, $1) AND table_name IN ('audit_event','audit_log') AND privilege_type IN ('UPDATE','DELETE')`,
          [group],
        );
        expect(audit.rows[0].n).toBe(0);
        const create = await c.query(`SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS c`);
        expect(create.rows[0].c).toBe(false);
      });
    });

    it.skipIf(!READY)("TC-071 runtime cannot disable triggers (ai_output, audit table)", async () => {
      await asRuntime(a, async (c) => {
        const { table } = await auditTable(c);
        expectDenied(await attempt(c, "ALTER TABLE ai_output DISABLE TRIGGER ALL"), "ALTER TABLE ai_output DISABLE TRIGGER ALL");
        expectDenied(await attempt(c, `ALTER TABLE ${table} DISABLE TRIGGER ALL`), `ALTER TABLE ${table} DISABLE TRIGGER ALL`);
      });
    });

    it.skipIf(!READY)("TC-072 runtime cannot truncate or run DDL", async () => {
      await asRuntime(a, async (c) => {
        const { table } = await auditTable(c);
        expectDenied(await attempt(c, `TRUNCATE ${table}`), `TRUNCATE ${table}`);
        expectDenied(await attempt(c, "CREATE TABLE p02_probe_x(i int)"), "CREATE TABLE");
        expectDenied(await attempt(c, `DROP TABLE ${table}`), `DROP TABLE ${table}`);
      });
    });

    it.skipIf(!READY)("TC-073 / AT-FR015-21 audit append-only: UPDATE/DELETE change no row (42501, or 0 rows via the legacy rules) and no privilege", async () => {
      await asRuntime(a, async (c) => {
        const { table, column } = await auditTable(c);
        const snapshot = async () =>
          (await c.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM ${table} t`)).rows[0];
        const before = await snapshot();
        for (const sql of [`UPDATE ${table} SET ${column} = ${column}`, `DELETE FROM ${table}`]) {
          const o = await attempt(c, sql);
          // amended TC-073 (AM-P02-D): 42501, or (domain DBs with the legacy DO INSTEAD NOTHING rules) 0 rows affected
          if (o.ok) expect(o.rowCount, `${sql}: rows affected`).toBe(0);
          else expectDenied(o, sql);
          expect(await snapshot(), `${sql}: audit rows unchanged`).toEqual(before);
        }
        const priv = await c.query(
          `SELECT has_table_privilege(current_user, $1, 'UPDATE') AS u, has_table_privilege(current_user, $1, 'DELETE') AS d`,
          [table],
        );
        expect(priv.rows[0]).toEqual({ u: false, d: false });
      });
    });

    it.skipIf(!READY)("TC-076 a table created by a later migration (as the migrator) gets the runtime grants; no TRUNCATE", async () => {
      await inBootstrappedTx(a, async (c) => {
        await c.query(`SET LOCAL ROLE ${migrator}`);
        const created = await attempt(c, "CREATE TABLE p02_tc076_later (id int PRIMARY KEY, note text)");
        expect(created.ok, created.message).toBe(true);
        const g = await attempt(c, grantsSql(a));
        expect(g.ok, `grants.sql re-run as ${migrator}: ${g.message}`).toBe(true);
        await c.query(`SET LOCAL ROLE ${api}`);
        const ins = await attempt(c, "INSERT INTO p02_tc076_later VALUES (1, 'x')");
        expect(ins.ok, ins.message).toBe(true);
        expect((await attempt(c, "SELECT count(*)::int AS n FROM p02_tc076_later")).rows?.[0].n).toBe(1);
        expectDenied(await attempt(c, "TRUNCATE p02_tc076_later"), "TRUNCATE p02_tc076_later");
      });
    });

    it.skipIf(!READY)("TC-078 gate tables only via ai_signoff_runtime: DELETE ai_output / UPDATE ai_signoff → 42501, valid INSERT succeeds", async () => {
      await asRuntime(a, async (c) => {
        expectDenied(await attempt(c, "DELETE FROM ai_output"), "DELETE FROM ai_output");
        expectDenied(await attempt(c, "UPDATE ai_signoff SET basis = 'x'"), "UPDATE ai_signoff SET basis");
        const ins = await attempt(
          c,
          `INSERT INTO ai_output (app, output_type, subject_ref, node_path, payload, model_ref, requested_by)
           VALUES ('dopams', 'RISK_FLAG', 'p02:tc078', 'ap.r1.d1', '{}', 'stub@1', 'analyst.one') RETURNING status`,
        );
        expect(ins.ok, ins.message).toBe(true);
        expect(ins.rows?.[0].status).toBe("PENDING_REVIEW");
      });
    });

    it.skipIf(!READY)("TC-053 runtime has no destructive privilege: DELETE ai_output, TRUNCATE ai_signoff, CREATE TRIGGER (ai_output_use clause: P12)", async () => {
      await asRuntime(a, async (c) => {
        expectDenied(await attempt(c, "DELETE FROM ai_output"), "DELETE FROM ai_output");
        const t = await attempt(c, "TRUNCATE ai_signoff");
        expect(t.ok).toBe(false);
        expect(`${t.code} ${t.message}`).toMatch(/^42501 |AI_GATE_NO_TRUNCATE/);
        expectDenied(
          await attempt(c, "CREATE TRIGGER p02_x BEFORE INSERT ON ai_output FOR EACH ROW EXECUTE FUNCTION ai_output_insert_fn()"),
          "CREATE TRIGGER on ai_output",
        );
      });
    });

    it.skipIf(!READY)("TC-020 immutability as the runtime login: transitions guarded by triggers (exact codes)", async () => {
      await asRuntime(a, async (c) => {
        const signed = await raiseOutput(c);
        const s = await signOff(c, signed);
        expect(s.ok, s.message).toBe(true);
        const pending = await raiseOutput(c, { type: "PATROL_RECOMMENDATION", expires: new Date(Date.now() + 3_600_000).toISOString() });
        const fresh = await raiseOutput(c);
        expectCode(await attempt(c, "UPDATE ai_output SET status = 'SIGNED_CONCUR' WHERE output_id = $1", [fresh]), "AI_OUTPUT_NO_SIGNOFF", "status change without sign-off");
        expectCode(await attempt(c, "UPDATE ai_output SET status = 'REJECTED' WHERE output_id = $1", [signed]), "AI_OUTPUT_STATUS_FINAL", "status change on a final row");
        expectCode(await attempt(c, "UPDATE ai_output SET status = 'EXPIRED' WHERE output_id = $1", [pending]), "AI_OUTPUT_NOT_EXPIRED", "EXPIRED before expires_at");
        for (const t of ["ai_output_type", "ai_output_type_audit", "ai_output", "ai_signoff"]) {
          const r = await attempt(c, `TRUNCATE ${t}`);
          expect(r.ok, `TRUNCATE ${t}`).toBe(false);
          expect(`${r.code} ${r.message}`, `TRUNCATE ${t}`).toMatch(/^42501 |AI_GATE_NO_TRUNCATE/);
        }
        expectDenied(await attempt(c, "ALTER TABLE ai_signoff DISABLE TRIGGER ALL"), "ALTER TABLE ai_signoff DISABLE TRIGGER ALL");
      });
    });

    it.skipIf(!READY)("TC-020 immutability as the runtime login: UPDATE/DELETE ai_signoff, UPDATE payload, DELETE ai_output → 42501 (codes asserted as owner)", async () => {
      await asRuntime(a, async (c) => {
        const signed = await raiseOutput(c);
        expect((await signOff(c, signed)).ok).toBe(true);
        const fresh = await raiseOutput(c);
        expectDenied(await attempt(c, "UPDATE ai_signoff SET basis = basis WHERE output_id = $1", [signed]), "UPDATE ai_signoff");
        expectDenied(await attempt(c, "DELETE FROM ai_signoff WHERE output_id = $1", [signed]), "DELETE ai_signoff");
        expectDenied(await attempt(c, `UPDATE ai_output SET payload = '{"k":2}' WHERE output_id = $1`, [fresh]), "UPDATE ai_output.payload");
        expectDenied(await attempt(c, "DELETE FROM ai_output WHERE output_id = $1", [fresh]), "DELETE ai_output");
      });
    });

    it.skipIf(!READY)("AM-012-1 (AMB-17): the worker login raises but can never sign (42501); the api login signs", async () => {
      await inBootstrappedTx(a, async (c) => {
        await c.query(`SET LOCAL ROLE ${a.rolePrefix}_worker`);
        const out = await raiseOutput(c);
        expectDenied(await signOff(c, out), "worker INSERT ai_signoff");
        await c.query("RESET ROLE");
        await c.query(`SET LOCAL ROLE ${api}`);
        const s = await signOff(c, out);
        expect(s.ok, s.message).toBe(true);
      });
    });

    it.skipIf(!READY)("TC-020 / TC-035 trigger layer as the owner (migrator): the same statements raise the gate codes", async () => {
      await inBootstrappedTx(a, async (c) => {
        await c.query(`SET LOCAL ROLE ${migrator}`);
        const signed = await raiseOutput(c);
        expect((await signOff(c, signed)).ok).toBe(true);
        const fresh = await raiseOutput(c);
        expectCode(await attempt(c, "UPDATE ai_signoff SET basis = basis WHERE output_id = $1", [signed]), "AI_SIGNOFF_IMMUTABLE", "UPDATE ai_signoff");
        expectCode(await attempt(c, "DELETE FROM ai_signoff WHERE output_id = $1", [signed]), "AI_SIGNOFF_IMMUTABLE", "DELETE ai_signoff");
        expectCode(await attempt(c, `UPDATE ai_output SET payload = '{"k":2}' WHERE output_id = $1`, [fresh]), "AI_OUTPUT_IMMUTABLE", "UPDATE ai_output.payload");
        expectCode(await attempt(c, "DELETE FROM ai_output WHERE output_id = $1", [fresh]), "AI_OUTPUT_IMMUTABLE", "DELETE ai_output");
        for (const t of ["ai_output_type_audit", "ai_signoff"]) {
          expectCode(await attempt(c, `TRUNCATE ${t}`), "AI_GATE_NO_TRUNCATE", `TRUNCATE ${t} as owner`);
        }
        // ai_output_type / ai_output alone are refused earlier by PostgreSQL's FK check (0A000); with their referencing
        // tables the statement reaches the BEFORE TRUNCATE trigger. From P12 migration 002 adds more referencing tables
        // (ai_output_use and the legacy link columns), so the statement names the ledger and cascades to the legacy
        // tables — the gate tables' BEFORE TRUNCATE trigger must still refuse it.
        expectCode(
          await attempt(c, "TRUNCATE ai_output_type, ai_output_type_audit, ai_output, ai_signoff, ai_output_use CASCADE"),
          "AI_GATE_NO_TRUNCATE",
          "TRUNCATE all gate tables as owner",
        );
        expectCode(await attempt(c, "TRUNCATE ai_output_use"), "AI_GATE_NO_TRUNCATE", "TRUNCATE ai_output_use as owner");
        expect((await attempt(c, "UPDATE ai_output_type SET min_rank_level = 2 WHERE output_type = 'TRANSLATION'")).ok).toBe(true);
        expectCode(await attempt(c, "UPDATE ai_output_type_audit SET app_user_id = 'x'"), "AUDIT_APPEND_ONLY", "UPDATE ai_output_type_audit as owner");
        expectCode(await attempt(c, "DELETE FROM ai_output_type_audit"), "AUDIT_APPEND_ONLY", "DELETE ai_output_type_audit as owner");
      });
    });

    it.skipIf(!READY)("TC-035 type audit append-only as the runtime login: UPDATE/DELETE ai_output_type_audit → 42501 (AUDIT_APPEND_ONLY as owner)", async () => {
      await asRuntime(a, async (c) => {
        const u = await attempt(c, "UPDATE ai_output_type SET min_rank_level = 2 WHERE output_type = 'TRANSLATION'");
        expect(u.ok, u.message).toBe(true); // permitted column update → one audit row
        expectDenied(await attempt(c, "UPDATE ai_output_type_audit SET app_user_id = 'x'"), "UPDATE ai_output_type_audit");
        expectDenied(await attempt(c, "DELETE FROM ai_output_type_audit"), "DELETE ai_output_type_audit");
      });
    });
  });
}

describe("TH-DB-READY", () => {
  it("the three domain test databases are probed", () => {
    expect(dbs.map((d) => d.db)).toEqual(["dopams", "forensic", "social_media"]);
  });
});

for (const a of dbs) appCases(a);

// P11: TS-FR012-DB-01 on a fresh kavach-shaped gate DB (always runs; FAILS — never skips — when the gate DB is not ready)
gateCases();
