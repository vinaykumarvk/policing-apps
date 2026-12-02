/**
 * Generator CLI (LLD FR-002 §5.1, §10).
 *   generate.ts --seed <int> --firs <int 1000..2000000> --profile train|holdout [--dry-run --out <dir>]
 * Exit codes: 0 ok; 1 database error (rolled back); 2 invalid arguments or impossible plan; 3 run/id range exists.
 * Loads as the owner (CCTNS_SIM_MIGRATOR_DATABASE_URL, D-10). When that variable is unset outside production, a
 * fresh throwaway local container is used (scripts/local-env.ts; TS-FR002-PERF-01 "fresh DB").
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { resolveSslConfig } from "../src/db";
import { ArgError, PlanTooDenseError, PlantedExceedsReferenceError, canonicalFiles, generate, parseArgs, writeCanonical, sha256, GenOptions } from "../src/generator";
import { RunExistsError, loadRun } from "../src/generator/load";
import type { GenParams } from "../src/generator/careers";

export interface MainIo {
  out: (s: string) => void;
  err: (s: string) => void;
  overrides?: Partial<GenParams>;
  migratorUrl?: string;
}

export async function main(argv: string[], io: MainIo = { out: console.log, err: console.error }): Promise<number> {
  const t0 = Date.now();
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof ArgError) {
      io.err(e.message);
      return 2;
    }
    throw e;
  }
  const opts: GenOptions = { seed: args.seed, firs: args.firs, profile: args.profile, overrides: io.overrides };
  let res: ReturnType<typeof generate>;
  try {
    res = generate(opts);
  } catch (e) {
    if (e instanceof PlanTooDenseError) {
      io.err(e.message);
      return 2;
    }
    if (e instanceof PlantedExceedsReferenceError) {
      io.err(e.message);
      return 3; // AM-002-1
    }
    throw e;
  }
  io.out(`[GEN] ${args.profile} planned ${res.stats.firCount} FIRs, ${res.stats.persons} persons (${Math.round((Date.now() - t0) / 1000)}s)`);
  const summary = { run_id: res.runId, profile: args.profile, seed: args.seed, firs: args.firs, planted: res.summary, persons: res.stats.persons };
  if (args.dryRun) {
    const dir = args.out as string;
    const manifest = writeCanonical(dir, canonicalFiles(res.tables));
    writeFileSync(path.join(dir, "plan.json"), JSON.stringify(res.plan, null, 1) + "\n");
    io.out(JSON.stringify({ ...summary, duration_s: Math.round((Date.now() - t0) / 100) / 10, manifest_sha256: sha256(manifest) }));
    return 0;
  }
  let url = io.migratorUrl ?? process.env.CCTNS_SIM_MIGRATOR_DATABASE_URL;
  if (!url) {
    if (process.env.NODE_ENV === "production") {
      io.err("FATAL: CCTNS_SIM_MIGRATOR_DATABASE_URL must be set");
      return 1;
    }
    const { ensureContainer, provisionDb, LOCAL } = await import("./local-env");
    io.err(`[GEN] CCTNS_SIM_MIGRATOR_DATABASE_URL is not set: using a fresh throwaway local container ${LOCAL.perf.name} (127.0.0.1:${LOCAL.perf.port})`);
    const urls = await ensureContainer("perf", true);
    await provisionDb("perf", urls, "cctns_sim", { quiet: true });
    url = urls.migrator("cctns_sim");
  }
  const client = new pg.Client({ connectionString: url, ssl: resolveSslConfig(url) });
  try {
    await client.connect();
    await loadRun(client, res, io.out);
  } catch (e) {
    if (e instanceof RunExistsError) {
      io.err(e.message);
      return 3;
    }
    io.err(`ERROR: database: ${(e as Error).message} (transaction rolled back, nothing loaded)`);
    return 1;
  } finally {
    await client.end().catch(() => undefined);
  }
  io.out(JSON.stringify({ ...summary, duration_s: Math.round((Date.now() - t0) / 100) / 10, loaded: true }));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`ERROR: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
