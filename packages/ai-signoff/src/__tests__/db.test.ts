/**
 * DB-level cases for the gate DDL and the CAV-B05 role split on the domain databases (phase P02).
 *
 *   LLD FR-015-tests.md  "Database roles (WP-6)"  TC-070..TC-074, TC-076, TC-078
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
import { randomBytes } from "crypto";
import path from "path";
import pg from "pg";
import type { AppDb } from "../test-global-setup";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const BOOTSTRAP = readFileSync(path.join(REPO_ROOT, "deploy/db-roles/bootstrap.sql"), "utf8");
const dbs = inject("gateDbs");

interface SqlOutcome {
  ok: boolean;
  code?: string; // SQLSTATE
  message?: string;
  rows?: any[];
}

/** psql `-v name=value` + `\gexec`: run each SELECT, then execute every value it returns (bootstrap.sql). */
async function runBootstrap(c: pg.Client, vars: Record<string, string>): Promise<void> {
  const body = BOOTSTRAP.split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n");
  for (const chunk of body.split("\\gexec")) {
    const sql = chunk.trim();
    if (!sql) continue;
    const bound = sql.replace(/:'(\w+)'/g, (_, n: string) => {
      if (!(n in vars)) throw new Error(`bootstrap.sql uses psql variable ${n} that the test did not set`);
      return pg.escapeLiteral(vars[n]);
    });
    const gen = await c.query({ text: bound, rowMode: "array" });
    for (const row of gen.rows) await c.query(String(row[0]));
  }
}

function bootstrapVars(a: AppDb): Record<string, string> {
  const pw = randomBytes(12).toString("hex"); // rolled back with the transaction
  return {
    db: a.db,
    migrator: `${a.rolePrefix}_migrator`,
    logins: `${a.rolePrefix}_api,${a.rolePrefix}_worker`,
    schemas: "public",
    migrator_password: pw,
    login_password: pw,
  };
}

function grantsSql(a: AppDb): string {
  return readFileSync(path.join(REPO_ROOT, "apps", `${a.app}-api`, "migrations-grants", "grants.sql"), "utf8");
}

/**
 * One rolled-back transaction: bootstrap (DBA) → grants.sql (as the owner/DBA, so the new logins join the groups)
 * → fn. `fn` switches role itself with SET LOCAL ROLE.
 */
async function inBootstrappedTx<T>(a: AppDb, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: a.url });
  await c.connect();
  try {
    await c.query("BEGIN");
    await runBootstrap(c, bootstrapVars(a));
    await c.query(grantsSql(a));
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    await c.end();
  }
}

async function asRuntime<T>(a: AppDb, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  return inBootstrappedTx(a, async (c) => {
    await c.query(`SET LOCAL ROLE ${a.rolePrefix}_api`);
    return fn(c);
  });
}

let sp = 0;
async function attempt(c: pg.Client, sql: string, params: unknown[] = []): Promise<SqlOutcome> {
  const name = `p${++sp}`;
  await c.query(`SAVEPOINT ${name}`);
  try {
    const r = await c.query(sql, params);
    await c.query(`RELEASE SAVEPOINT ${name}`);
    return { ok: true, rows: r.rows };
  } catch (e: any) {
    await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
    return { ok: false, code: e.code, message: String(e.message) };
  }
}

/** Refused with SQLSTATE 42501 (insufficient privilege / must be owner). */
function expectDenied(o: SqlOutcome, what: string): void {
  expect(o.ok, `${what} unexpectedly succeeded`).toBe(false);
  expect(o.code, `${what}: ${o.message}`).toBe("42501");
}

/** Refused by a gate trigger with the exact error code (P0001, message starts with the code). */
function expectCode(o: SqlOutcome, code: string, what: string): void {
  expect(o.ok, `${what} unexpectedly succeeded`).toBe(false);
  expect(o.message ?? "", `${what}: SQLSTATE ${o.code} ${o.message}`).toMatch(new RegExp(`^${code}\\b`));
}

const BASIS = "Reviewed the linked evidence and concur with this assessment";

async function raiseOutput(c: pg.Client, opts: { type?: string; expires?: string } = {}): Promise<string> {
  const r = await c.query(
    `INSERT INTO ai_output (app, output_type, subject_ref, node_path, payload, model_ref, requested_by, expires_at)
     VALUES ('dopams', $1, 'p02:subject', 'ap.r1.d1', '{"k":1}', 'stub@1', 'analyst.one', $2::timestamptz)
     RETURNING output_id`,
    [opts.type ?? "RISK_FLAG", opts.expires ?? null],
  );
  return r.rows[0].output_id;
}

async function signOff(c: pg.Client, outputId: string): Promise<SqlOutcome> {
  return attempt(
    c,
    `INSERT INTO ai_signoff (output_id, signer_user_id, signer_rank, signer_rank_level, signer_designation, signer_node_path, decision, basis)
     VALUES ($1, 'sp.district', 'SP', 4, 'Superintendent of Police', 'ap.r1', 'CONCUR', $2)`,
    [outputId, BASIS],
  );
}

async function auditTable(c: pg.Client): Promise<{ table: string; column: string }> {
  const r = await c.query(
    `SELECT c.relname AS table, (SELECT attname FROM pg_attribute WHERE attrelid = c.oid AND attnum = 1) AS column
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('audit_event','audit_log') ORDER BY 1 LIMIT 1`,
  );
  return r.rows[0];
}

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

    it.skipIf(!READY)("TC-073 / AT-FR015-21 audit trail append-only: UPDATE and DELETE an audit row → 42501", async () => {
      await asRuntime(a, async (c) => {
        const { table, column } = await auditTable(c);
        expectDenied(await attempt(c, `UPDATE ${table} SET ${column} = ${column}`), `UPDATE ${table}`);
        expectDenied(await attempt(c, `DELETE FROM ${table}`), `DELETE FROM ${table}`);
      });
    });

    it.skipIf(!READY)("TC-074 gate ledger hidden: INSERT INTO / SELECT FROM ai_output_use → 42501", async () => {
      await asRuntime(a, async (c) => {
        expectDenied(
          await attempt(c, "INSERT INTO ai_output_use (output_id, subject_ref) VALUES (gen_random_uuid(), 'p02-probe')"),
          "INSERT INTO ai_output_use",
        );
        expectDenied(await attempt(c, "SELECT count(*) FROM ai_output_use"), "SELECT FROM ai_output_use");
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

    it.skipIf(!READY)("TC-053 runtime has no destructive privilege: DELETE ai_output, TRUNCATE ai_signoff, CREATE TRIGGER, INSERT ai_output_use", async () => {
      await asRuntime(a, async (c) => {
        expectDenied(await attempt(c, "DELETE FROM ai_output"), "DELETE FROM ai_output");
        const t = await attempt(c, "TRUNCATE ai_signoff");
        expect(t.ok).toBe(false);
        expect(`${t.code} ${t.message}`).toMatch(/^42501 |AI_GATE_NO_TRUNCATE/);
        expectDenied(
          await attempt(c, "CREATE TRIGGER p02_x BEFORE INSERT ON ai_output FOR EACH ROW EXECUTE FUNCTION ai_output_insert_fn()"),
          "CREATE TRIGGER on ai_output",
        );
        expectDenied(
          await attempt(c, "INSERT INTO ai_output_use (output_id, subject_ref) VALUES (gen_random_uuid(), 'p02-probe')"),
          "INSERT INTO ai_output_use",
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

    it.skipIf(!READY)("TC-020 immutability as the runtime login: UPDATE/DELETE ai_signoff → AI_SIGNOFF_IMMUTABLE, payload/DELETE ai_output → AI_OUTPUT_IMMUTABLE", async () => {
      await asRuntime(a, async (c) => {
        const signed = await raiseOutput(c);
        expect((await signOff(c, signed)).ok).toBe(true);
        const fresh = await raiseOutput(c);
        expectCode(await attempt(c, "UPDATE ai_signoff SET basis = basis WHERE output_id = $1", [signed]), "AI_SIGNOFF_IMMUTABLE", "UPDATE ai_signoff");
        expectCode(await attempt(c, "DELETE FROM ai_signoff WHERE output_id = $1", [signed]), "AI_SIGNOFF_IMMUTABLE", "DELETE ai_signoff");
        expectCode(await attempt(c, `UPDATE ai_output SET payload = '{"k":2}' WHERE output_id = $1`, [fresh]), "AI_OUTPUT_IMMUTABLE", "UPDATE ai_output.payload");
        expectCode(await attempt(c, "DELETE FROM ai_output WHERE output_id = $1", [fresh]), "AI_OUTPUT_IMMUTABLE", "DELETE ai_output");
      });
    });

    it.skipIf(!READY)("TC-020 trigger layer as the owner (migrator): the same statements raise the gate codes", async () => {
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
        // tables the statement reaches the BEFORE TRUNCATE trigger
        expectCode(await attempt(c, "TRUNCATE ai_output_type, ai_output_type_audit, ai_output, ai_signoff"), "AI_GATE_NO_TRUNCATE", "TRUNCATE all gate tables as owner");
        expect((await attempt(c, "UPDATE ai_output_type SET min_rank_level = 2 WHERE output_type = 'TRANSLATION'")).ok).toBe(true);
        expectCode(await attempt(c, "UPDATE ai_output_type_audit SET app_user_id = 'x'"), "AUDIT_APPEND_ONLY", "UPDATE ai_output_type_audit as owner");
        expectCode(await attempt(c, "DELETE FROM ai_output_type_audit"), "AUDIT_APPEND_ONLY", "DELETE ai_output_type_audit as owner");
      });
    });

    it.skipIf(!READY)("TC-035 type audit append-only as the runtime login: UPDATE/DELETE ai_output_type_audit → AUDIT_APPEND_ONLY", async () => {
      await asRuntime(a, async (c) => {
        const u = await attempt(c, "UPDATE ai_output_type SET min_rank_level = 2 WHERE output_type = 'TRANSLATION'");
        expect(u.ok, u.message).toBe(true); // permitted column update → one audit row
        expectCode(await attempt(c, "UPDATE ai_output_type_audit SET app_user_id = 'x'"), "AUDIT_APPEND_ONLY", "UPDATE ai_output_type_audit");
        expectCode(await attempt(c, "DELETE FROM ai_output_type_audit"), "AUDIT_APPEND_ONLY", "DELETE ai_output_type_audit");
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
