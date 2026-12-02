/**
 * Shared helpers for the @puda/ai-signoff DB-level cases (db.test.ts; ai-output-use.p12-pending.ts).
 * Every case runs in one rolled-back transaction: bootstrap.sql as the DBA (psql \gexec emulated), grants.sql,
 * then SET LOCAL ROLE; each probe statement under a SAVEPOINT.
 */
import { expect } from "vitest";
import { readFileSync } from "fs";
import { randomBytes } from "crypto";
import path from "path";
import pg from "pg";
import type { AppDb } from "../test-global-setup";

export const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const BOOTSTRAP = readFileSync(path.join(REPO_ROOT, "deploy/db-roles/bootstrap.sql"), "utf8");

export interface SqlOutcome {
  ok: boolean;
  code?: string; // SQLSTATE
  message?: string;
  rows?: any[];
  rowCount?: number;
}

/** psql `-v name=value` + `\gexec`: run each SELECT, then execute every value it returns (bootstrap.sql). */
export async function runBootstrap(c: pg.Client, vars: Record<string, string>): Promise<void> {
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

export function bootstrapVars(a: AppDb): Record<string, string> {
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

export function grantsSql(a: AppDb): string {
  return readFileSync(path.join(REPO_ROOT, "apps", `${a.app}-api`, "migrations-grants", "grants.sql"), "utf8");
}

/**
 * One rolled-back transaction: bootstrap (DBA) → grants.sql (as the owner/DBA, so the new logins join the groups)
 * → fn. `fn` switches role itself with SET LOCAL ROLE.
 */
export async function inBootstrappedTx<T>(a: AppDb, fn: (c: pg.Client) => Promise<T>): Promise<T> {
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

export async function asRuntime<T>(a: AppDb, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  return inBootstrappedTx(a, async (c) => {
    await c.query(`SET LOCAL ROLE ${a.rolePrefix}_api`);
    return fn(c);
  });
}

let sp = 0;
export async function attempt(c: pg.Client, sql: string, params: unknown[] = []): Promise<SqlOutcome> {
  const name = `p${++sp}`;
  await c.query(`SAVEPOINT ${name}`);
  try {
    const r = await c.query(sql, params);
    await c.query(`RELEASE SAVEPOINT ${name}`);
    return { ok: true, rows: r.rows, rowCount: r.rowCount ?? 0 };
  } catch (e: any) {
    await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
    return { ok: false, code: e.code, message: String(e.message) };
  }
}

/** Refused with SQLSTATE 42501 (insufficient privilege / must be owner). */
export function expectDenied(o: SqlOutcome, what: string): void {
  expect(o.ok, `${what} unexpectedly succeeded`).toBe(false);
  expect(o.code, `${what}: ${o.message}`).toBe("42501");
}

/** Refused by a gate trigger with the exact error code (P0001, message starts with the code). */
export function expectCode(o: SqlOutcome, code: string, what: string): void {
  expect(o.ok, `${what} unexpectedly succeeded`).toBe(false);
  expect(o.message ?? "", `${what}: SQLSTATE ${o.code} ${o.message}`).toMatch(new RegExp(`^${code}\\b`));
}

export const BASIS = "Reviewed the linked evidence and concur with this assessment";

export async function raiseOutput(c: pg.Client, opts: { type?: string; expires?: string } = {}): Promise<string> {
  const r = await c.query(
    `INSERT INTO ai_output (app, output_type, subject_ref, node_path, payload, model_ref, requested_by, expires_at)
     VALUES ('dopams', $1, 'p02:subject', 'ap.r1.d1', '{"k":1}', 'stub@1', 'analyst.one', $2::timestamptz)
     RETURNING output_id`,
    [opts.type ?? "RISK_FLAG", opts.expires ?? null],
  );
  return r.rows[0].output_id;
}

export async function signOff(c: pg.Client, outputId: string): Promise<SqlOutcome> {
  return attempt(
    c,
    `INSERT INTO ai_signoff (output_id, signer_user_id, signer_rank, signer_rank_level, signer_designation, signer_node_path, decision, basis)
     VALUES ($1, 'sp.district', 'SP', 4, 'Superintendent of Police', 'ap.r1', 'CONCUR', $2)`,
    [outputId, BASIS],
  );
}

export async function auditTable(c: pg.Client): Promise<{ table: string; column: string }> {
  const r = await c.query(
    `SELECT c.relname AS table, (SELECT attname FROM pg_attribute WHERE attrelid = c.oid AND attnum = 1) AS column
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('audit_event','audit_log') ORDER BY 1 LIMIT 1`,
  );
  return r.rows[0];
}
