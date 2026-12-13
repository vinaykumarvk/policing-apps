// D-P5-4 migrations: schema read_side with the read models, the search index and event_outbox + event_consumed
// (outboxDdl), guarded grants; re-runnable (G-P5-002: twice in a row on the same database); no fingerprint or raw
// identifier column (G-P5-008).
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

describe("read-side migrations", () => {
  it("every table lives in schema read_side, including the api-core outbox", async () => {
    const t = (await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'read_side'")).rows.map((r) => r.table_name);
    for (const n of ["case_view", "finding_view", "person_record", "person_case", "entity_view", "entity_member", "entity_link", "search_document", "event_outbox", "event_consumed", "schema_migrations"])
      expect(t).toContain(n);
    const applied = (await pool.query<{ filename: string }>("SELECT filename FROM read_side.schema_migrations ORDER BY filename")).rows.map((r) => r.filename);
    expect(applied).toEqual(["001_read_side_schema.sql", "002_event_outbox.sql", "003_outbox_trace_context.sql"]);
  });

  it("no column is named for a fingerprint, a raw identifier, a name or an age", async () => {
    const cols = (await pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'read_side'")).rows.map((r) => r.column_name);
    const raw = /(fingerprint|_fps$|name_key|age_band|mobile|phone|aadhaar|uid_no|national_id|full_name|display_name|canonical_name|^name$|name_en|date_of_birth|^dob$|^age$|age_yrs|handle)/;
    expect(cols.filter((c) => raw.test(c))).toEqual([]);
  });

  it("re-running the manifest twice applies nothing new and succeeds (grants re-applied)", async () => {
    const r1 = await runMigrationManifest(pool, migrationManifest, { log: quiet, dev: true });
    const r2 = await runMigrationManifest(pool, migrationManifest, { log: quiet, dev: true });
    expect(r1.applied).toEqual([]);
    expect(r2.applied).toEqual([]);
  });

  it("grants: none without the read_side_runtime group role; least privilege once it exists", async () => {
    await pool.query("DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'read_side_runtime') THEN DROP OWNED BY read_side_runtime; DROP ROLE read_side_runtime; END IF; END $$");
    await runMigrationManifest(pool, migrationManifest, { log: quiet });
    await pool.query("CREATE ROLE read_side_runtime NOLOGIN");
    try {
      await runMigrationManifest(pool, migrationManifest, { log: quiet });
      const priv = async (table: string, p: string) =>
        (await pool.query<{ ok: boolean }>("SELECT has_table_privilege('read_side_runtime', $1, $2) AS ok", [table, p])).rows[0].ok;
      expect(await priv("read_side.case_view", "UPDATE")).toBe(true);
      expect(await priv("read_side.case_view", "DELETE")).toBe(false);
      expect(await priv("read_side.entity_member", "DELETE")).toBe(true);
      expect(await priv("read_side.event_outbox", "INSERT")).toBe(true);
      expect(await priv("read_side.event_outbox", "DELETE")).toBe(false);
      const col = (await pool.query<{ ok: boolean }>("SELECT has_column_privilege('read_side_runtime', 'read_side.event_outbox', 'published_at', 'UPDATE') AS ok")).rows[0].ok;
      expect(col).toBe(true);
    } finally {
      await pool.query("DROP OWNED BY read_side_runtime; DROP ROLE read_side_runtime");
    }
  });
});
