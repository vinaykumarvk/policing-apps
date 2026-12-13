// D-P5-3 migrations: schema entity_registry with the registry tables plus event_outbox + event_consumed (outboxDdl) and
// guarded grants; re-runnable (G-P5-002: twice in a row on the same database); no raw identifier column (G-P5-008).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { runMigrationManifest } from "@puda/api-core";
import { migrationManifest } from "../migration-manifest";
import { newPool } from "./helpers";

let pool: pg.Pool;
beforeAll(() => {
  pool = newPool(2);
});
afterAll(async () => {
  await pool.end();
});

const quiet = () => undefined;

describe("entity-registry migrations", () => {
  it("every table lives in schema entity_registry, including the api-core outbox", async () => {
    const t = (await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'entity_registry'")).rows.map((r) => r.table_name);
    for (const n of ["observation", "entity", "entity_member", "merge_candidate", "pair_suppression", "merge_record", "audit_event", "event_outbox", "event_consumed", "schema_migrations"])
      expect(t).toContain(n);
    const applied = (await pool.query<{ filename: string }>("SELECT filename FROM entity_registry.schema_migrations ORDER BY filename")).rows.map((r) => r.filename);
    expect(applied).toEqual(["001_entity_registry_schema.sql", "002_event_outbox.sql", "003_outbox_trace_context.sql"]);
  });

  it("no column is named for a raw identifier, name or age", async () => {
    const cols = (await pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'entity_registry'")).rows.map((r) => r.column_name);
    const raw = /^(mobile.*|phone|phone_number|aadhaar.*|uid_no|.*full_name|display_name|canonical_name|name|name_en|date_of_birth|dob|age|age_yrs|handle|handles)$/;
    expect(cols.filter((c) => raw.test(c))).toEqual([]);
  });

  it("re-running the manifest twice applies nothing new and succeeds (grants re-applied)", async () => {
    const r1 = await runMigrationManifest(pool, migrationManifest, { log: quiet, dev: true });
    const r2 = await runMigrationManifest(pool, migrationManifest, { log: quiet, dev: true });
    expect(r1.applied).toEqual([]);
    expect(r2.applied).toEqual([]);
  });

  it("grants: none without the entity_registry_runtime group role; least privilege once it exists", async () => {
    await pool.query("DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'entity_registry_runtime') THEN DROP OWNED BY entity_registry_runtime; DROP ROLE entity_registry_runtime; END IF; END $$");
    await runMigrationManifest(pool, migrationManifest, { log: quiet });
    await pool.query("CREATE ROLE entity_registry_runtime NOLOGIN");
    try {
      await runMigrationManifest(pool, migrationManifest, { log: quiet });
      const priv = async (table: string, p: string) =>
        (await pool.query<{ ok: boolean }>("SELECT has_table_privilege('entity_registry_runtime', $1, $2) AS ok", [table, p])).rows[0].ok;
      expect(await priv("entity_registry.entity_member", "DELETE")).toBe(true);
      expect(await priv("entity_registry.merge_record", "UPDATE")).toBe(true);
      expect(await priv("entity_registry.merge_record", "DELETE")).toBe(false);
      expect(await priv("entity_registry.audit_event", "UPDATE")).toBe(false);
      expect(await priv("entity_registry.event_outbox", "INSERT")).toBe(true);
      expect(await priv("entity_registry.event_outbox", "DELETE")).toBe(false);
      const col = (await pool.query<{ ok: boolean }>("SELECT has_column_privilege('entity_registry_runtime', 'entity_registry.event_outbox', 'published_at', 'UPDATE') AS ok")).rows[0].ok;
      expect(col).toBe(true);
    } finally {
      await pool.query("DROP OWNED BY entity_registry_runtime; DROP ROLE entity_registry_runtime");
    }
  });
});
