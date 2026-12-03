// CAV-P02-D (phased-plan amendment AM-P02-D; FR-015 TC-073 strict; `npm run test:dopams -- audit-append-only`):
// migration 069 replaced the DO INSTEAD NOTHING rules on audit_event / custody_event with raising triggers.
// UPDATE / DELETE by the runtime login → 42501 (no privilege); by the owner → AUDIT_APPEND_ONLY (P0001); rows unchanged.
import { describe, expect, it } from "vitest";
import pg from "pg";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";

const RUNTIME_URL = process.env.P02_PROBE_DOPAMS_URL;

async function snapshot(c: { query: typeof query }, table: string, idCol: string, id: string): Promise<string> {
  return JSON.stringify((await c.query(`SELECT * FROM ${table} WHERE ${idCol} = $1`, [id])).rows[0]);
}

describe("CAV-P02-D dopams audit tables are append-only (raising trigger, not a silent rule)", () => {
  it.skipIf(!DB_READY)("no DO INSTEAD NOTHING rule remains; the AUDIT_APPEND_ONLY triggers exist", async () => {
    const rules = await query(`SELECT rulename FROM pg_rules WHERE tablename IN ('audit_event','custody_event')`);
    expect(rules.rows).toEqual([]);
    const trg = await query(
      `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('audit_event'::regclass, 'custody_event'::regclass) AND tgname LIKE 'trg_%' ORDER BY 1`,
    );
    expect(trg.rows.map((r) => r.tgname)).toEqual(
      expect.arrayContaining(["trg_audit_event_append_only", "trg_audit_event_no_truncate", "trg_custody_event_append_only", "trg_custody_event_no_truncate"]),
    );
  });

  it.skipIf(!DB_READY)("as the owner: UPDATE / DELETE / TRUNCATE raise AUDIT_APPEND_ONLY and the rows are unchanged", async () => {
    const a = (await query(`SELECT audit_id FROM audit_event ORDER BY created_at LIMIT 1`)).rows[0].audit_id as string;
    const ce = (await query(`SELECT event_id FROM custody_event ORDER BY created_at LIMIT 1`)).rows[0].event_id as string;
    const before = [await snapshot({ query }, "audit_event", "audit_id", a), await snapshot({ query }, "custody_event", "event_id", ce)];
    for (const sql of [
      [`UPDATE audit_event SET event_type = 'TAMPERED' WHERE audit_id = $1`, a],
      [`DELETE FROM audit_event WHERE audit_id = $1`, a],
      [`UPDATE custody_event SET notes = 'tampered' WHERE event_id = $1`, ce],
      [`DELETE FROM custody_event WHERE event_id = $1`, ce],
    ] as const) {
      await expect(query(sql[0], [sql[1]]), sql[0]).rejects.toThrow(/^AUDIT_APPEND_ONLY/);
    }
    await expect(query(`TRUNCATE audit_event`)).rejects.toThrow(/AUDIT_APPEND_ONLY|cannot truncate/);
    expect([await snapshot({ query }, "audit_event", "audit_id", a), await snapshot({ query }, "custody_event", "event_id", ce)]).toEqual(before);
  });

  it.skipIf(!DB_READY)("as the runtime login (dopams_api): UPDATE / DELETE → 42501 and the rows are unchanged", async () => {
    expect(RUNTIME_URL, "P02_PROBE_DOPAMS_URL (runtime login on a CAV-B05 DB, checks/lib/test-env.sh) must be set").toBeTruthy();
    const c = new pg.Client({ connectionString: RUNTIME_URL });
    await c.connect();
    try {
      expect((await c.query(`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`)).rows[0].rolsuper).toBe(false);
      await c.query(`INSERT INTO audit_event (entity_type, entity_id, event_type, actor_type, actor_id) VALUES ('probe', gen_random_uuid(), 'CAV_P02_D_PROBE', 'SYSTEM', gen_random_uuid())`);
      const id = (await c.query(`SELECT audit_id FROM audit_event WHERE event_type = 'CAV_P02_D_PROBE' ORDER BY created_at DESC LIMIT 1`)).rows[0].audit_id as string;
      const before = await snapshot(c as unknown as { query: typeof query }, "audit_event", "audit_id", id);
      for (const sql of [`UPDATE audit_event SET event_type = 'TAMPERED' WHERE audit_id = $1`, `DELETE FROM audit_event WHERE audit_id = $1`]) {
        await expect(c.query(sql, [id]), sql).rejects.toMatchObject({ code: "42501" });
      }
      expect(await snapshot(c as unknown as { query: typeof query }, "audit_event", "audit_id", id)).toBe(before);
    } finally {
      await c.end();
    }
  });
});
