// D-P4-2 migrations: schema case_fir with connector_cursor, connector_dead_letter, event_outbox + event_consumed (from
// outboxDdl) and guarded grants; re-runnable (G-P4-002: twice in a row on the same database).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { outboxDdl, runMigrationManifest } from "@puda/api-core";
import { expandOutboxMarker, migrationManifest } from "../migration-manifest";
import { newPool } from "./helpers";

let pool: pg.Pool;
beforeAll(() => {
  pool = newPool(2);
});
afterAll(async () => {
  await pool.end();
});

const quiet = () => undefined;

describe("case-fir migrations", () => {
  it("the migrated database has schema case_fir with the D-P4-2 tables and the outboxDdl columns", async () => {
    const t = (await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'case_fir'")).rows.map((r) => r.table_name);
    for (const n of ["connector_cursor", "connector_dead_letter", "event_outbox", "event_consumed", "audit_event", "schema_migrations"]) expect(t).toContain(n);
    const cols = (await pool.query<{ table_name: string; column_name: string }>("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'case_fir'")).rows;
    const has = (tb: string, c: string) => cols.some((r) => r.table_name === tb && r.column_name === c);
    for (const c of ["id", "event_id", "topic", "event_key", "ordering_key", "envelope", "created_at", "published_at", "attempts", "last_error", "trace_context"]) expect(has("event_outbox", c), c).toBe(true);
    for (const c of ["consumer", "topic", "event_key", "event_id", "consumed_at"]) expect(has("event_consumed", c), c).toBe(true);
    const applied = (await pool.query<{ filename: string }>("SELECT filename FROM case_fir.schema_migrations ORDER BY filename")).rows.map((r) => r.filename);
    expect(applied).toEqual(["001_case_fir_schema.sql", "002_event_outbox.sql", "003_outbox_trace_context.sql"]);
  });

  it("the outbox marker expands to outboxDdl('case_fir'); other SQL is unchanged", () => {
    expect(expandOutboxMarker("002_event_outbox.sql", "-- header\n-- @outbox-ddl case_fir\n")).toBe(`-- header\n${outboxDdl("case_fir")}\n`);
    expect(expandOutboxMarker("001.sql", "SELECT 1;")).toBe("SELECT 1;");
  });

  it("re-running the manifest twice applies nothing new and succeeds (grants re-applied)", async () => {
    const r1 = await runMigrationManifest(pool, migrationManifest, { log: quiet, dev: true });
    const r2 = await runMigrationManifest(pool, migrationManifest, { log: quiet, dev: true });
    expect(r1.applied).toEqual([]);
    expect(r2.applied).toEqual([]);
  });

  it("grants: none without the case_fir_runtime group role; DML for it once it exists", async () => {
    await pool.query("DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'case_fir_runtime') THEN DROP OWNED BY case_fir_runtime; DROP ROLE case_fir_runtime; END IF; END $$");
    await runMigrationManifest(pool, migrationManifest, { log: quiet });
    await pool.query("CREATE ROLE case_fir_runtime NOLOGIN");
    try {
      await runMigrationManifest(pool, migrationManifest, { log: quiet });
      const priv = async (table: string, p: string) =>
        (await pool.query<{ ok: boolean }>("SELECT has_table_privilege('case_fir_runtime', $1, $2) AS ok", [table, p])).rows[0].ok;
      expect(await priv("case_fir.connector_cursor", "UPDATE")).toBe(true);
      expect(await priv("case_fir.event_outbox", "INSERT")).toBe(true);
      expect(await priv("case_fir.event_outbox", "DELETE")).toBe(false);
      expect(await priv("case_fir.connector_dead_letter", "DELETE")).toBe(true);
      expect(await priv("case_fir.audit_event", "UPDATE")).toBe(false);
      const col = (await pool.query<{ ok: boolean }>("SELECT has_column_privilege('case_fir_runtime', 'case_fir.event_outbox', 'published_at', 'UPDATE') AS ok")).rows[0].ok;
      expect(col).toBe(true);
    } finally {
      await pool.query("DROP OWNED BY case_fir_runtime; DROP ROLE case_fir_runtime");
    }
  });
});
