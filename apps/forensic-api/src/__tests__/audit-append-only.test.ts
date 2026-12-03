/**
 * CAV-P02-D (phased-plan AM-P02-D; FR-015 TC-073 strict) — `npm run test:forensic -- audit-append-only`.
 * Migration 050 replaced the DO INSTEAD NOTHING rules on audit_event / custody_event with raising triggers:
 *   - as the runtime login forensic_api (its runtime grant group forensic_runtime via SET LOCAL ROLE in a rolled-back transaction, asRuntimeLogin): UPDATE / DELETE on audit_event
 *     → 42501 (no privilege) and the rows are unchanged (custody_event keeps the runtime's DML grant from
 *     schema-roles.sql; there the raising trigger is the refusal — asserted on a real row as the owner);
 *   - as the owner (the superuser test login): UPDATE / DELETE / TRUNCATE → AUDIT_APPEND_ONLY (P0001), rows unchanged —
 *     never the former silent "0 rows".
 */
import { asRuntimeLogin } from "../../../../packages/ai-signoff/src/testing/domain-fixtures";
import { describe, expect, it } from "vitest";
import pg from "pg";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";

const ZERO = "00000000-0000-0000-0000-000000000000";

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "OK";
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return err.code === "P0001" ? String(err.message).split(":")[0] : String(err.code);
  }
}

describe("CAV-P02-D audit tables are append-only (raising trigger, not a silent rule)", () => {
  it.skipIf(!DB_READY)("owner: UPDATE / DELETE / TRUNCATE audit_event → AUDIT_APPEND_ONLY; the row is unchanged", async () => {
    const ins = await query(
      `INSERT INTO audit_event (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, created_at)
       VALUES ('p12_probe', $1, 'P12_APPEND_ONLY_PROBE', 'SYSTEM', $1, '{"v":1}', NOW()) RETURNING audit_event_id AS audit_id, event_type, payload_jsonb`,
      [ZERO],
    );
    const row = ins.rows[0];
    expect(await codeOf(() => query(`UPDATE audit_event SET event_type = 'TAMPERED' WHERE audit_event_id = $1`, [row.audit_id]))).toBe("AUDIT_APPEND_ONLY");
    expect(await codeOf(() => query(`DELETE FROM audit_event WHERE audit_event_id = $1`, [row.audit_id]))).toBe("AUDIT_APPEND_ONLY");
    expect(await codeOf(() => query(`TRUNCATE audit_event`))).toBe("AUDIT_APPEND_ONLY");
    const after = (await query(`SELECT event_type, payload_jsonb FROM audit_event WHERE audit_event_id = $1`, [row.audit_id])).rows[0];
    expect(after).toEqual({ event_type: row.event_type, payload_jsonb: row.payload_jsonb });
  });

  it.skipIf(!DB_READY)("owner: custody_event UPDATE / DELETE → AUDIT_APPEND_ONLY (no rule rewrites the statement any more)", async () => {
    const rules = await query(`SELECT rulename FROM pg_rules WHERE tablename IN ('audit_event','custody_event')`);
    expect(rules.rows).toEqual([]);
    const existing = (await query(`SELECT event_id FROM custody_event LIMIT 1`)).rows[0];
    if (existing) {
      expect(await codeOf(() => query(`UPDATE custody_event SET event_id = event_id WHERE event_id = $1`, [existing.event_id]))).toBe("AUDIT_APPEND_ONLY");
      expect(await codeOf(() => query(`DELETE FROM custody_event WHERE event_id = $1`, [existing.event_id]))).toBe("AUDIT_APPEND_ONLY");
    }
    const trg = await query(
      `SELECT c.relname, t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgname IN ('trg_audit_event_append_only','trg_audit_event_no_truncate','trg_custody_event_append_only','trg_custody_event_no_truncate') ORDER BY 2`,
    );
    expect(trg.rows.map((r: { tgname: string }) => r.tgname)).toEqual([
      "trg_audit_event_append_only",
      "trg_audit_event_no_truncate",
      "trg_custody_event_append_only",
      "trg_custody_event_no_truncate",
    ]);
  });

  it.skipIf(!DB_READY)("runtime login forensic_api: UPDATE / DELETE / TRUNCATE on audit_event → 42501, rows unchanged", async () => {
    await asRuntimeLogin("forensic", async (c) => {
      // other suites append audit rows concurrently, so "unchanged" is asserted on the existing rows, not the row count
      const snapshot = async () =>
        JSON.stringify((await c.query(`SELECT * FROM audit_event WHERE created_at < now() - interval '1 second' ORDER BY created_at, chain_position LIMIT 50`)).rows);
      const before = await snapshot();
      for (const sql of [
        `UPDATE audit_event SET event_type = 'TAMPERED'`,
        `DELETE FROM audit_event`,
        `TRUNCATE audit_event`,
      ]) {
        expect(await codeOf(() => c.query(sql)), sql).toBe("42501");
      }
      expect(await snapshot()).toBe(before);
    });
  });
});
