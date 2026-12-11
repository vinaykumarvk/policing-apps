/**
 * Connector cursor reset (LLD FR-009 §6.3, D-9.7) — the ONLY way the CCTNS cursor moves backwards or changes mode.
 * Moved from apps/kavach-api/scripts with the poller (ADR-006 P4-02); the cursor lives in case_fir.connector_cursor.
 *   npx tsx apps/case-fir-api/scripts/reset-connector-cursor.ts --connector cctns --to <n> --mode simulator|real --actor <id>
 * OPERATOR ACTION on any deployed stack. Requires the poller to be stopped: it takes pg_try_advisory_lock(7100009) and
 * exits 1 if the lock is held. Writes one audit row `connector.cursor.reset` (case_fir.audit_event) and its
 * audit.event.v1 (case_fir.event_outbox) in the same transaction; the relay publishes it when case-fir runs again.
 * Database: CCTNS_DATABASE_URL.
 */
import type { Pool } from "pg";
import { CCTNS_POLLER_LOCK_KEY } from "@puda/api-integrations";
import { createCaseFirPool } from "../src/db";
import { writeAuditEvent } from "../src/audit";

export interface ResetArgs {
  connector: string;
  to: string;
  mode: "simulator" | "real";
  actor: string;
}

export class ResetRefused extends Error {}

export function parseResetArgs(argv: string[]): ResetArgs {
  const get = (f: string) => {
    const i = argv.indexOf(f);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const connector = get("--connector");
  const to = get("--to");
  const mode = get("--mode");
  const actor = get("--actor");
  if (connector !== "cctns") throw new ResetRefused("--connector must be cctns");
  if (!to || !/^\d{1,19}$/.test(to)) throw new ResetRefused("--to must be a non-negative integer");
  if (mode !== "simulator" && mode !== "real") throw new ResetRefused("--mode must be simulator or real");
  if (!actor || !actor.trim()) throw new ResetRefused("--actor is required");
  return { connector, to: BigInt(to).toString(), mode, actor: actor.trim() };
}

export async function resetConnectorCursor(pool: Pick<Pool, "connect">, a: ResetArgs): Promise<{ previous: { cursor: string; mode: string } | null }> {
  const c = await pool.connect();
  try {
    const got = (await c.query("SELECT pg_try_advisory_lock($1) AS ok", [CCTNS_POLLER_LOCK_KEY])).rows[0]?.ok === true;
    if (!got) throw new ResetRefused("the connector poller holds the lock (stop case-fir first)");
    try {
      await c.query("BEGIN");
      const prev = await c.query("SELECT cursor_value, mode FROM case_fir.connector_cursor WHERE connector = $1 FOR UPDATE", [a.connector]);
      if (prev.rowCount) {
        await c.query("UPDATE case_fir.connector_cursor SET cursor_value = $2, mode = $3, updated_at = now() WHERE connector = $1", [a.connector, a.to, a.mode]);
      } else {
        await c.query("INSERT INTO case_fir.connector_cursor (connector, mode, cursor_value) VALUES ($1, $3, $2)", [a.connector, a.to, a.mode]);
      }
      const previous = prev.rowCount ? { cursor: prev.rows[0].cursor_value as string, mode: prev.rows[0].mode as string } : null;
      // ADR-006 D-P4-4: the audit row and its audit.event.v1 commit with the cursor change
      await writeAuditEvent(c, {
        actorUserId: a.actor,
        action: "connector.cursor.reset",
        resource: `connector:${a.connector}`,
        outcome: "ALLOWED",
        detail: { to: a.to, mode: a.mode, previous },
      });
      await c.query("COMMIT");
      return { previous };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      await c.query("SELECT pg_advisory_unlock($1)", [CCTNS_POLLER_LOCK_KEY]).catch(() => undefined);
    }
  } finally {
    c.release();
  }
}

async function main(): Promise<void> {
  let args: ResetArgs;
  try {
    args = parseResetArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`usage: reset-connector-cursor.ts --connector cctns --to <n> --mode simulator|real --actor <id> (${(e as Error).message})`);
    process.exit(2);
  }
  const url = process.env.CCTNS_DATABASE_URL;
  if (!url) {
    console.error("FATAL: CCTNS_DATABASE_URL must be set");
    process.exit(1);
  }
  const pool = createCaseFirPool(url);
  try {
    const r = await resetConnectorCursor(pool, args);
    console.log(JSON.stringify({ connector: args.connector, cursor: args.to, mode: args.mode, previous: r.previous }));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`[reset-connector-cursor] REFUSED/FAILED ${(e as Error).message}`);
    process.exit(1);
  });
}
