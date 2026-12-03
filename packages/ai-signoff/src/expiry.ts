/**
 * Expiry (LLD FR-012 §4.8, D-12; AC-012-5; SM-AI-OUTPUT T-AO-04). expireDue runs the DB function; startExpirySweep is the
 * per-app 5-minute scheduler guarded by a transaction advisory lock so concurrent replicas/ticks never double-sweep.
 */
import type { Pool, PoolClient } from "pg";
import type { AppId } from "./migrations";

export const EXPIRY_SWEEP_INTERVAL_MS = 300_000;
export const EXPIRY_SWEEP_FIRST_RUN_MS = 10_000;
export const EXPIRY_LOCK_KEY = "ai_signoff.expire_due";

export interface SweepLogger {
  info(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export async function expireDue(client: Pick<PoolClient, "query">): Promise<number> {
  const r = await client.query("SELECT ai_output_expire_due() AS n");
  return Number(r.rows[0]?.n ?? 0);
}

/** One sweep: BEGIN; advisory xact lock (skip when held); expireDue; COMMIT. Returns null when skipped. */
export async function sweepOnce(pool: Pick<Pool, "connect">): Promise<number | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const l = await client.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [EXPIRY_LOCK_KEY]);
    if (!l.rows[0]?.ok) {
      await client.query("ROLLBACK");
      return null;
    }
    const n = await expireDue(client);
    await client.query("COMMIT");
    return n;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export function startExpirySweep(
  pool: Pool,
  opts: { app: AppId; intervalMs?: number; firstRunMs?: number; log: SweepLogger; onExpired?: (n: number) => Promise<void> },
): { stop(): Promise<void> } {
  const interval = opts.intervalMs ?? EXPIRY_SWEEP_INTERVAL_MS;
  let stopped = false;
  let running: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  const tick = async () => {
    try {
      const n = await sweepOnce(pool);
      if (n !== null && n > 0) {
        opts.log.info({ app: opts.app, expired: n, metric: "ai_output_expired_total" }, "ai_output expiry sweep");
        if (opts.onExpired) await opts.onExpired(n);
      }
    } catch (err) {
      opts.log.error({ app: opts.app, error: (err as Error).message }, "ai_output expiry sweep failed");
    }
  };
  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = tick().finally(() => {
        running = null;
        schedule(interval);
      });
    }, ms);
    timer.unref?.();
  };
  schedule(opts.firstRunMs ?? EXPIRY_SWEEP_FIRST_RUN_MS);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (running) await running;
    },
  };
}
