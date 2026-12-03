// Worker job registry (LLD FR-009 §8, shared decision D-S10). FR-011 / FR-012 / FR-013 append jobs to jobs.ts.
// Each tick: skipped while the previous run of the same job is still running; the run happens inside a short
// transaction holding pg_try_advisory_xact_lock(hashtext('kavach.job.' || name)) — false → skipped, so a job runs at
// most once per tick across worker replicas. Errors are caught, logged and kept in status(); a failing job never
// stops the worker.
import type { Pool } from "pg";

type LogFn = (message: string, fields?: Record<string, unknown>) => void;
export interface WorkerLogger {
  info: LogFn;
  warn: LogFn;
  error: LogFn;
}

export interface WorkerContext {
  pool: Pool;
  log: WorkerLogger;
  signal: AbortSignal;
}

export interface WorkerJob {
  /** unique, e.g. "alert-rule-sweep" (FR-011), "ai-output-expire" (FR-012), "evaluation-watchdog" (FR-013) */
  name: string;
  intervalMs: number;
  /** default false */
  runOnStart?: boolean;
  run(ctx: WorkerContext): Promise<void>;
}

export interface JobStatus {
  lastRunAt: string | null;
  lastError: string | null;
  running: boolean;
  runs: number;
  skipped: number;
}

export function createJobRegistry(ctx: WorkerContext) {
  const jobs = new Map<string, WorkerJob>();
  const state = new Map<string, JobStatus>();
  const timers = new Map<string, NodeJS.Timeout>();
  const inflight = new Set<Promise<void>>();
  let started = false;

  async function runJob(job: WorkerJob): Promise<void> {
    const st = state.get(job.name) as JobStatus;
    if (st.running) {
      st.skipped++; // overlapping tick
      return;
    }
    st.running = true;
    const t0 = Date.now();
    let ran = false;
    let ok = true;
    const client = await ctx.pool.connect().catch((e) => {
      st.lastError = (e as Error).message;
      return null;
    });
    if (!client) {
      st.running = false;
      return;
    }
    let broken = false;
    try {
      await client.query("BEGIN");
      const got = (await client.query("SELECT pg_try_advisory_xact_lock(hashtext('kavach.job.' || $1)) AS ok", [job.name])).rows[0]?.ok === true;
      if (!got) {
        st.skipped++;
      } else {
        ran = true;
        try {
          await job.run(ctx);
          st.lastError = null;
        } catch (e) {
          ok = false;
          st.lastError = (e as Error)?.message ?? String(e);
          ctx.log.error("worker job failed", { job: job.name, error: st.lastError });
        }
        st.runs++;
        st.lastRunAt = new Date().toISOString();
      }
      await client.query("COMMIT");
    } catch (e) {
      broken = true;
      st.lastError = (e as Error).message;
      await client.query("ROLLBACK").catch(() => undefined);
    } finally {
      client.release(broken ? true : undefined);
      st.running = false;
    }
    if (ran) ctx.log.info("METRIC", { metric: "kavach_worker_job", job: job.name, duration_ms: Date.now() - t0, ok });
  }

  /** next wall-clock multiple of the interval, so replicas tick together and the advisory lock picks one of them */
  function aligned(intervalMs: number): number {
    return intervalMs - (Date.now() % intervalMs);
  }

  function schedule(job: WorkerJob, ms: number): void {
    if (!started || ctx.signal.aborted) return;
    timers.set(
      job.name,
      setTimeout(() => {
        const p = runJob(job).finally(() => inflight.delete(p));
        inflight.add(p);
        schedule(job, aligned(job.intervalMs)); // fixed rate; an overlapping tick is skipped by runJob
      }, ms),
    );
  }

  return {
    register(job: WorkerJob): void {
      if (jobs.has(job.name)) throw new Error(`worker job already registered: ${job.name}`);
      if (!(job.intervalMs > 0)) throw new Error(`worker job ${job.name}: intervalMs must be > 0`);
      jobs.set(job.name, job);
      state.set(job.name, { lastRunAt: null, lastError: null, running: false, runs: 0, skipped: 0 });
      if (started) schedule(job, job.runOnStart ? 0 : aligned(job.intervalMs));
    },
    start(): void {
      if (started) return;
      started = true;
      for (const job of jobs.values()) schedule(job, job.runOnStart ? 0 : aligned(job.intervalMs));
    },
    async stop(): Promise<void> {
      started = false;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      await Promise.allSettled([...inflight]);
    },
    status(): Record<string, JobStatus> {
      return Object.fromEntries([...state.entries()].map(([k, v]) => [k, { ...v }]));
    },
  };
}

export type JobRegistry = ReturnType<typeof createJobRegistry>;
