// TS-FR009-INT-03 — procedure P-1 event lag (lld/FR-009-tests.md; TC-009-52; NFR-2 / nfr-thresholds.yaml:
// max <= 60 s, p95 <= 30 s; AC-009-3). The worker runs as a child process of the real entry point (KAVACH_MODE=worker,
// kavach_worker) fed by the case-fir stand-in upstream polling every 5000 ms (ADR-006 D-P4-2; case-fir's default
// CASE_FIR_POLL_INTERVAL_MS); the FR-002 injector writes 500 FIRs over 10 minutes.
// lag = analytics.fir_event.enriched_at − cctns_outbox.fir_change.changed_at, joined on (fir_id, record_version)
// across the two databases (same database server, same clock). The exit code is the verdict.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Kafka } from "kafkajs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  freshSimDb,
  kavachUrls,
  maxChangeSeq,
  q,
  requireEventsEnv,
  resetKavach,
  resetTopics,
  startSim,
  startUpstream,
  startWorkerProcess,
  testKafka,
  waitFor,
  workerEnv,
  type SimHandle,
  type Upstream,
  type WorkerProcess,
} from "../helpers/events";
import { REPO } from "../db-env";

const NFR2_MAX_S = 60;
const NFR2_P95_S = 30;

let kafka: Kafka;
let sim: SimHandle;
let simDb: Awaited<ReturnType<typeof freshSimDb>>;
let worker: WorkerProcess | null = null;
let upstream: Upstream | null = null;
const W = kavachUrls;

beforeAll(async () => {
  requireEventsEnv();
  kafka = testKafka();
  await resetTopics(kafka);
  await resetKavach();
  simDb = await freshSimDb("p1");
  // steady state, no backlog (AT-FR009-12 precondition): the bulk-loaded D-SIM-1K outbox history is not re-published
  await q(simDb.admin, "DELETE FROM cctns_outbox.fir_change");
  sim = await startSim(simDb.api);
}, 300_000);

afterAll(async () => {
  await upstream?.stop();
  if (worker && worker.child.exitCode === null) worker.child.kill("SIGTERM");
  await sim?.close();
});

function percentile(sorted: number[], p: number): number {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i];
}

describe("TS-FR009-INT-03 P-1 event-to-store lag (NFR-2)", () => {
  it("TC-009-52: 500 FIRs over 10 min → max lag <= 60 s and p95 <= 30 s; every FIR present in analytics.fir_event", async () => {
    const startSeq = await maxChangeSeq(simDb.api);
    const env = workerEnv(sim, `kavach-enrichment-p1-${randomBytes(3).toString("hex")}`);
    worker = await startWorkerProcess(env);
    await waitFor(async () => /kavach worker started/.test((worker as WorkerProcess).out()), 60_000, "worker started", 250);
    // ADR-006 D-P4-2: the producer (case-fir stand-in) polls at case-fir's default interval (5000 ms)
    upstream = await startUpstream({ sim, fromSeq: startSeq, intervalMs: 5000 });

    const committed: Array<[number, number]> = [];
    const inj = spawn(
      process.execPath,
      ["--import", "tsx", path.join(REPO, "apps/cctns-simulator/scripts/inject.ts"), "--count", "500", "--per-minute", "50", "--update-ratio", "0", "--rollback-ratio", "0", "--seed", "11"],
      { cwd: path.join(REPO, "apps/cctns-simulator"), env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_SSL: "false", CCTNS_SIM_DATABASE_URL: simDb.api }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let buf = "";
    inj.stdout.on("data", (d) => {
      buf += String(d);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const m = /^COMMITTED (\d+) (\d+)$/.exec(buf.slice(0, i).trim());
        if (m) committed.push([Number(m[1]), Number(m[2])]);
        buf = buf.slice(i + 1);
      }
    });
    const code = await new Promise<number | null>((r) => inj.on("exit", r));
    expect(code).toBe(0);
    expect(committed).toHaveLength(500);

    const firIds = committed.map(([id]) => id);
    await waitFor(async () => {
      const r = await q<{ n: string }>(W().worker, "SELECT count(DISTINCT fir_id) AS n FROM analytics.fir_event WHERE fir_id = ANY($1::bigint[])", [firIds]);
      return Number(r[0].n) === 500;
    }, 120_000, "all 500 FIRs stored", 1000);

    const stored = await q<{ fir_id: string; record_version: number; enriched_ms: string }>(
      W().worker,
      "SELECT fir_id, record_version, (EXTRACT(EPOCH FROM enriched_at) * 1000)::bigint::text AS enriched_ms FROM analytics.fir_event WHERE fir_id = ANY($1::bigint[])",
      [firIds],
    );
    const changes = await q<{ fir_id: string; record_version: number; changed_ms: string }>(
      simDb.api,
      "SELECT fir_id, record_version, (EXTRACT(EPOCH FROM changed_at) * 1000)::bigint::text AS changed_ms FROM cctns_outbox.fir_change WHERE fir_id = ANY($1::bigint[])",
      [firIds],
    );
    const changedAt = new Map(changes.map((c) => [`${c.fir_id}:${c.record_version}`, Number(c.changed_ms)]));
    const lags = stored
      .map((s) => {
        const c = changedAt.get(`${s.fir_id}:${s.record_version}`);
        return c === undefined ? null : (Number(s.enriched_ms) - c) / 1000;
      })
      .filter((x): x is number => x !== null)
      .sort((a, b) => a - b);
    expect(lags.length).toBeGreaterThanOrEqual(500);
    const p95 = percentile(lags, 0.95);
    const max = lags[lags.length - 1];
    const p50 = percentile(lags, 0.5);
    console.log(`[P-1] ${JSON.stringify({ firs: 500, samples: lags.length, p50_s: p50, p95_s: p95, max_s: max, min_s: lags[0], poll_interval_ms: 5000 })}`);
    expect(max).toBeLessThanOrEqual(NFR2_MAX_S);
    expect(p95).toBeLessThanOrEqual(NFR2_P95_S);
    // the last 20 FIRs are present in the analytics store (map endpoint arrives with FR-011)
    const last20 = firIds.slice(-20);
    const present = await q<{ n: string }>(W().worker, "SELECT count(DISTINCT fir_id) AS n FROM analytics.fir_event WHERE fir_id = ANY($1::bigint[])", [last20]);
    expect(Number(present[0].n)).toBe(20);
  });
});
