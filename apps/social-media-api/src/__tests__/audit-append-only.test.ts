// CAV-P02-D (`npm run test:social-media -- audit-append-only`; TC-073 strict): audit_log and custody_event are
// append-only — UPDATE / DELETE as the runtime login sm_api → 42501, as the owner → AUDIT_APPEND_ONLY (raising trigger,
// migration 071, no more silent DO INSTEAD NOTHING); the rows are unchanged either way.
import { describe, expect, it } from "vitest";
import pg from "pg";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";

async function attempt(run: (sql: string, p?: unknown[]) => Promise<unknown>, sql: string, params: unknown[] = []): Promise<{ code?: string; message?: string }> {
  try {
    await run(sql, params);
    return {};
  } catch (e) {
    return { code: (e as { code?: string }).code, message: (e as Error).message };
  }
}

describe("audit_log / custody_event append-only (CAV-P02-D)", () => {
  it.skipIf(!DB_READY)("the legacy DO INSTEAD NOTHING rules are gone and raising triggers are present", async () => {
    const rules = await query(`SELECT rulename FROM pg_rules WHERE tablename IN ('audit_log','custody_event')`);
    expect(rules.rows).toEqual([]);
    const trg = await query(
      `SELECT c.relname, t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgname IN ('trg_audit_log_append_only','trg_audit_log_no_truncate','trg_custody_event_append_only','trg_custody_event_no_truncate') ORDER BY 2`,
    );
    expect(trg.rows).toHaveLength(4);
  });

  it.skipIf(!DB_READY)("as the owner: UPDATE / DELETE / TRUNCATE → AUDIT_APPEND_ONLY; rows unchanged", async () => {
    // other suites append concurrently: compare the rows that existed before the probes (ids + content digest)
    const snapshot = `SELECT count(*)::int AS n, md5(string_agg(audit_id::text || event_type || coalesce(payload_jsonb::text, ''), ',' ORDER BY audit_id)) AS d
                         FROM audit_log WHERE audit_id = ANY($1::uuid[])`;
    const ids = (await query(`SELECT audit_id FROM audit_log`)).rows.map((r: { audit_id: string }) => r.audit_id);
    expect(ids.length).toBeGreaterThan(0);
    const before = await query(snapshot, [ids]);
    // a custody row to probe (row triggers fire only on existing rows)
    await query(`INSERT INTO custody_event (evidence_id, event_type) VALUES (gen_random_uuid(), 'P12_PROBE')`);
    const custodyBefore = (await query(`SELECT count(*)::int AS n FROM custody_event WHERE event_type = 'P12_PROBE'`)).rows[0].n;
    const run = (sql: string, p?: unknown[]) => query(sql, p);
    for (const sql of [
      "UPDATE audit_log SET event_type = event_type",
      "DELETE FROM audit_log",
      "TRUNCATE audit_log",
      "UPDATE custody_event SET event_type = event_type",
      "DELETE FROM custody_event",
      "TRUNCATE custody_event",
    ]) {
      const r = await attempt(run, sql);
      expect(r.code, sql).toBe("P0001");
      expect(r.message, sql).toMatch(/^AUDIT_APPEND_ONLY\b/);
    }
    const after = await query(snapshot, [ids]);
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect((await query(`SELECT count(*)::int AS n FROM custody_event WHERE event_type = 'P12_PROBE'`)).rows[0].n).toBe(custodyBefore);
  });

  it.skipIf(!DB_READY)("as the runtime login sm_api: UPDATE / DELETE → 42501; rows unchanged", async () => {
    const url = process.env.P02_PROBE_SM_URL;
    expect(url, "P02_PROBE_SM_URL (runtime login on the CAV-B05 probe DB) must be set").toBeTruthy();
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      expect((await c.query(`SELECT current_user AS u`)).rows[0].u).toBe("sm_api");
      await c.query(`INSERT INTO audit_log (entity_type, entity_id, event_type, actor_type, actor_id) VALUES ('probe', gen_random_uuid(), 'P12_PROBE', 'SYSTEM', gen_random_uuid())`);
      const before = (await c.query(`SELECT count(*)::int AS n FROM audit_log WHERE event_type = 'P12_PROBE'`)).rows[0].n;
      await c.query(`INSERT INTO custody_event (evidence_id, event_type) VALUES (gen_random_uuid(), 'P12_PROBE')`);
      const run = (sql: string, p?: unknown[]) => c.query(sql, p);
      // audit_log: no UPDATE/DELETE privilege for the runtime login → 42501
      for (const sql of ["UPDATE audit_log SET event_type = 'X' WHERE event_type = 'P12_PROBE'", "DELETE FROM audit_log WHERE event_type = 'P12_PROBE'"]) {
        const r = await attempt(run, sql);
        expect(r.code, `${sql}: ${r.message}`).toBe("42501");
      }
      // custody_event: refused by the privilege layer (42501) or, where the login holds DML, by the raising trigger
      for (const sql of ["UPDATE custody_event SET event_type = 'X' WHERE event_type = 'P12_PROBE'", "DELETE FROM custody_event WHERE event_type = 'P12_PROBE'", "TRUNCATE custody_event"]) {
        const r = await attempt(run, sql);
        expect(r.code === "42501" || (r.code === "P0001" && /^AUDIT_APPEND_ONLY\b/.test(r.message ?? "")), `${sql}: ${r.code} ${r.message}`).toBe(true);
      }
      expect((await c.query(`SELECT count(*)::int AS n FROM custody_event WHERE event_type = 'P12_PROBE'`)).rows[0].n).toBeGreaterThan(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM audit_log WHERE event_type = 'P12_PROBE'`)).rows[0].n).toBe(before);
      expect((await c.query(`SELECT count(*)::int AS n FROM audit_log WHERE event_type = 'P12_PROBE'`)).rows[0].n).toBeGreaterThan(0);
    } finally {
      await c.end();
    }
  });
});
