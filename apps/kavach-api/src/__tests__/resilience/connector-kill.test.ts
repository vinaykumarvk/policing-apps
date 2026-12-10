// TS-FR009-INT-02 — procedure R-1 kill-and-restart (lld/FR-009-tests.md; TC-009-51; AC-009-5; AT-FR009-15;
// THR-FR009-EXACTLY-ONCE: missing 0, duplicates-after-dedup 0, rolled-back events 0). The worker runs as a child
// process of the real entry point (KAVACH_MODE=worker, kavach_worker login) and is SIGKILLed three times while the
// injector (FR-002 scripts/inject.ts) writes inserts, updates and rolled-back transactions, and 20 late-committing
// FIR transactions are held open. ADR-006 D-P4-2: the worker only consumes cctns.fir.v1; the producer side runs in the
// case-fir stand-in upstream (helpers/events.ts), so the kills exercise the consumer's exactly-once store (the
// connector's own kill-and-restart lives in case-fir: apps/case-fir-api/src/__tests__/cctns-simulator.int.test.ts).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Kafka } from "kafkajs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIR_TOPIC } from "@puda/api-integrations";
import { consumerLag } from "../../health/readiness";
import {
  freshSimDb,
  kavachUrls,
  maxChangeSeq,
  q,
  readTopic,
  requireEventsEnv,
  resetKavach,
  resetTopics,
  simInsertFir,
  simOpenTxn,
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

let kafka: Kafka;
let sim: SimHandle;
let simDb: Awaited<ReturnType<typeof freshSimDb>>;
const group = `kavach-enrichment-r1-${randomBytes(3).toString("hex")}`;
const W = kavachUrls;
const workers: WorkerProcess[] = [];
let upstream: Upstream | null = null;
const eventKeyOf = (value: string): string => (JSON.parse(value) as { event_key: string }).event_key;

beforeAll(async () => {
  requireEventsEnv();
  kafka = testKafka();
  await resetTopics(kafka); // R-1 step 1: fresh topics
  await resetKavach();
  simDb = await freshSimDb("r1");
  // no pre-history in the feed: D-SIM-1K was bulk-loaded with outbox rows; without this the connector's re-scan window
  // (D-9.4, cursor − 1000) would also publish those older committed keys after the cursor reset of step 1
  await q(simDb.admin, "DELETE FROM cctns_outbox.fir_change");
  sim = await startSim(simDb.api);
}, 300_000);

afterAll(async () => {
  await upstream?.stop();
  for (const w of workers) if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill("SIGKILL");
  await sim?.close();
});

function runInjector(args: string[]): { done: Promise<number | null>; committed: Array<[number, number]>; rolledBack: string[] } {
  const committed: Array<[number, number]> = [];
  const rolledBack: string[] = [];
  const child = spawn(process.execPath, ["--import", "tsx", path.join(REPO, "apps/cctns-simulator/scripts/inject.ts"), ...args], {
    cwd: path.join(REPO, "apps/cctns-simulator"),
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_SSL: "false", CCTNS_SIM_DATABASE_URL: simDb.api },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += String(d);
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      const c = /^COMMITTED (\d+) (\d+)$/.exec(line);
      if (c) committed.push([Number(c[1]), Number(c[2])]);
      const r = /^ROLLED_BACK (\S+)$/.exec(line);
      if (r) rolledBack.push(r[1]);
    }
  });
  let err = "";
  child.stderr.on("data", (d) => (err += String(d)));
  const done = new Promise<number | null>((resolve) =>
    child.on("exit", (code) => {
      if (code !== 0) console.error(`[R-1] injector exited ${code}: ${err.slice(-500)}`);
      resolve(code);
    }),
  );
  return { done, committed, rolledBack };
}

describe("TS-FR009-INT-02 R-1 kill-and-restart (THR-FR009-EXACTLY-ONCE)", () => {
  it("TC-009-51 / AT-FR009-15: 3 × SIGKILL + restart during 2000 writes (20 % updates, 10 % rollbacks, 20 late commits) → missing 0, duplicates after de-dup 0, rolled-back events 0", async () => {
    // step 1: upstream at the current end of the feed; a fresh consumer group (offsets = latest of the fresh topic)
    const startSeq = await maxChangeSeq(simDb.api);
    const env = workerEnv(sim, group);

    // step 3 (start first, so the writer's first change is already covered by a running consumer)
    let current = await startWorkerProcess(env);
    workers.push(current);
    await waitFor(async () => /kavach worker started/.test(current.out()), 60_000, "worker started", 250);
    upstream = await startUpstream({ sim, fromSeq: startSeq, intervalMs: 1000 });

    // step 2: writer + 20 late-committing FIR transactions held open 3 s each
    const inj = runInjector(["--count", "2000", "--per-minute", "2000", "--update-ratio", "0.2", "--rollback-ratio", "0.1", "--seed", "9"]);
    const late = (async () => {
      const out: Array<{ firId: number }> = [];
      for (let i = 0; i < 20; i++) {
        const c = await simOpenTxn(simDb.api);
        const f = await simInsertFir(simDb.api, {}, c);
        await new Promise((r) => setTimeout(r, 3000));
        await c.query("COMMIT");
        await c.end();
        out.push({ firId: f.firId });
        await new Promise((r) => setTimeout(r, 500));
      }
      return out;
    })();

    // kill at t = 15 s, 30 s, 45 s; restart within 1 s
    const t0 = Date.now();
    for (const at of [15_000, 30_000, 45_000]) {
      await new Promise((r) => setTimeout(r, Math.max(0, t0 + at - Date.now())));
      current.child.kill("SIGKILL");
      await current.exited;
      current = await startWorkerProcess(env);
      workers.push(current);
    }
    expect(await inj.done).toBe(0);
    await late;

    // step 4: every committed change published and consumer lag 0 (timeout 120 s after the writer finished)
    const endSeq = await maxChangeSeq(simDb.api);
    const pool = new Pool({ connectionString: W().worker, max: 1 });
    try {
      const committedKeys = (await q<{ k: string }>(simDb.api, "SELECT fir_id || ':' || record_version AS k FROM cctns_outbox.fir_change WHERE change_seq > $1", [startSeq.toString()])).map((r) => r.k);
      await waitFor(async () => committedKeys.every((k) => (upstream as Upstream).published.includes(k)), 120_000, "upstream caught up", 1000);
      await waitFor(async () => (await consumerLag(kafka, pool, group)).lagMessages === 0, 120_000, "consumer lag 0", 1000);
    } finally {
      await pool.end();
    }

    // step 5: assertions
    const expected = new Set(
      (await q<{ k: string }>(simDb.api, "SELECT fir_id || ':' || record_version AS k FROM cctns_outbox.fir_change WHERE change_seq > $1", [startSeq.toString()])).map((r) => r.k),
    );
    const msgs = await readTopic(kafka, FIR_TOPIC);
    const topicKeys = new Set(msgs.map((m) => eventKeyOf(m.value)));
    const missing = [...expected].filter((k) => !topicKeys.has(k));
    const stray = [...topicKeys].filter((k) => !expected.has(k));
    const dupRows = await q(W().admin, "SELECT fir_id, record_version, count(*) FROM analytics.fir_event GROUP BY 1, 2 HAVING count(*) > 1");
    const consumedKeys = new Set((await q<{ event_key: string }>(W().worker, "SELECT event_key FROM kavach.event_consumed WHERE consumer = 'kavach-fir'")).map((r) => r.event_key));
    const notConsumed = [...expected].filter((k) => !consumedKeys.has(k));
    const rolledRegNums = inj.rolledBack;
    const rolledOnTopic = msgs.filter((m) => rolledRegNums.includes(JSON.parse(m.value).data.fir_reg_num));
    const rolledInSim = await q<{ n: string }>(simDb.api, "SELECT count(*) AS n FROM cctns.t_fir_registration WHERE fir_reg_num = ANY($1::text[])", [rolledRegNums]);
    const report = {
      start_seq: startSeq.toString(),
      end_seq: endSeq.toString(),
      expected_keys: expected.size,
      committed_lines: inj.committed.length,
      rolled_back_lines: rolledRegNums.length,
      topic_messages: msgs.length,
      duplicates_before_dedup: msgs.length - topicKeys.size,
      missing: missing.length,
      stray: stray.length,
      duplicates_after_dedup: dupRows.length,
      not_consumed: notConsumed.length,
      rolled_back_events: rolledOnTopic.length,
    };
    console.log(`[R-1] ${JSON.stringify(report)}`);
    expect(expected.size).toBeGreaterThan(5000);
    expect(rolledRegNums.length).toBeGreaterThan(100);
    expect(missing, "missing keys").toEqual([]);
    expect(stray, "keys on the topic that were never committed").toEqual([]);
    expect(dupRows, "duplicates after de-dup").toEqual([]);
    expect(notConsumed, "expected keys not consumed").toEqual([]);
    expect(rolledOnTopic, "events for rolled-back FIRs").toEqual([]);
    expect(Number(rolledInSim[0].n)).toBe(0);
    for (const [firId, version] of inj.committed) expect(expected.has(`${firId}:${version}`)).toBe(true);
  });
});
