/**
 * DLQ replay (LLD FR-009 §6.1; T-EV-08; AC-009-4; ADR-006 D-P4-2 envelope DLQ).
 *   npx tsx apps/kavach-api/scripts/replay-dlq.ts --actor <platform user id> [--key <fir_id:version>]
 *       [--from-offset <n>] [--to-offset <n>] [--dry-run]
 * OPERATOR ACTION on any deployed stack (phased plan P10 rollback_retry). cctns.fir.v1.dlq holds the platform envelopes
 * the api-core consumer base dead-lettered (value = the original envelope bytes, key = the ordering key fir_id,
 * headers error / attempts / consumer / schema / producer / event_id / correlation_id). Snapshot of the DLQ end offsets
 * at start (records appended during the replay are not replayed); a fresh, never-committing consumer group reads from
 * the beginning; each record of consumer kavach-fir whose value is a cctns.fir.v1 envelope (matching --key on its
 * event_key) is re-published unchanged to cctns.fir.v1, keyed by fir_id. Replay is safe: the consumer de-duplicates by
 * (consumer, topic, event_key) in kavach.event_consumed. The DLQ is not truncated. One audit row `dlq.replay`.
 * Env: KAFKA_BROKERS, KAVACH_WORKER_DATABASE_URL (else KAVACH_DATABASE_URL).
 */
import type { Kafka } from "kafkajs";
import type { Pool } from "pg";
import { inAuditTransaction, kafkaTransport, type EventMessage } from "@puda/api-core";
import { enqueueKavachAudit } from "../src/events/audit-events";
import { FIR_DLQ_TOPIC, FIR_TOPIC, createKafka } from "@puda/api-integrations";
import { createKavachPool } from "../src/db";

const CONSUMER = "kavach-fir";

export interface ReplayOptions {
  actor: string;
  key?: string;
  fromOffset?: bigint;
  toOffset?: bigint;
  dryRun?: boolean;
  /** stop waiting after this long (default 60 s) */
  timeoutMs?: number;
}

export function parseReplayArgs(argv: string[]): ReplayOptions {
  const get = (f: string) => {
    const i = argv.indexOf(f);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const actor = get("--actor");
  if (!actor || !actor.trim()) throw new Error("--actor is required");
  const key = get("--key");
  if (key !== undefined && !/^[0-9]+:[0-9]+$/.test(key)) throw new Error("--key must be <fir_id>:<record_version>");
  const off = (f: string) => {
    const v = get(f);
    if (v === undefined) return undefined;
    if (!/^\d{1,19}$/.test(v)) throw new Error(`${f} must be a non-negative integer`);
    return BigInt(v);
  };
  return { actor: actor.trim(), key, fromOffset: off("--from-offset"), toOffset: off("--to-offset"), dryRun: argv.includes("--dry-run") };
}

/** The cctns.fir.v1 envelope in a DLQ value, or null (not JSON / another schema / no event_key). */
function envelopeOf(value: Buffer | null): { event_key: string; data: { fir_id: number } } | null {
  try {
    const v = JSON.parse(value?.toString("utf8") ?? "");
    if (v && typeof v === "object" && v.schema === FIR_TOPIC && typeof v.event_key === "string" && typeof v.data?.fir_id === "number") return v;
  } catch {
    // not JSON
  }
  return null;
}

export async function replayDlq(kafka: Kafka, brokers: string[], pool: Pick<Pool, "query">, o: ReplayOptions): Promise<{ replayed: number; skipped: number; matched: number }> {
  const admin = kafka.admin();
  await admin.connect();
  let high: Map<number, bigint>;
  try {
    high = new Map((await admin.fetchTopicOffsets(FIR_DLQ_TOPIC)).map((p) => [p.partition, BigInt(p.high)]));
  } finally {
    await admin.disconnect().catch(() => undefined);
  }
  const pending = new Set([...high.entries()].filter(([, h]) => h > 0n).map(([p]) => p));
  let replayed = 0;
  let skipped = 0;
  let matched = 0;
  const toSend: EventMessage[] = [];

  if (pending.size > 0) {
    const consumer = kafka.consumer({ groupId: `kavach-dlq-replay-${Date.now()}`, sessionTimeout: 30000 });
    await consumer.connect();
    try {
      await consumer.subscribe({ topic: FIR_DLQ_TOPIC, fromBeginning: true });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("replay timed out before reaching the DLQ end offsets")), o.timeoutMs ?? 60_000);
        consumer
          .run({
            autoCommit: false,
            eachMessage: async ({ partition, message }) => {
              const off = BigInt(message.offset);
              const end = high.get(partition) ?? 0n;
              if (off < end) {
                const inRange = (o.fromOffset === undefined || off >= o.fromOffset) && (o.toOffset === undefined || off <= o.toOffset);
                const env = envelopeOf(message.value);
                const consumerName = message.headers?.consumer?.toString();
                if (inRange && (o.key === undefined || env?.event_key === o.key)) {
                  matched++;
                  if (env && (consumerName === undefined || consumerName === CONSUMER) && message.value) {
                    const headers: Record<string, string> = { "dlq-replay": "true" };
                    for (const h of ["schema", "producer", "event_id", "correlation_id"]) {
                      const v = message.headers?.[h];
                      if (v !== undefined) headers[h] = v.toString();
                    }
                    const key = String(env.data.fir_id);
                    toSend.push({ key, orderingKey: key, value: message.value, headers });
                  } else skipped++;
                }
              }
              if (off + 1n >= end) {
                pending.delete(partition);
                if (pending.size === 0) {
                  clearTimeout(timer);
                  resolve();
                }
              }
            },
          })
          .catch(reject);
      });
    } finally {
      await consumer.disconnect().catch(() => undefined);
    }
  }

  if (!o.dryRun && toSend.length > 0) {
    const transport = kafkaTransport({ brokers, clientId: "kavach-dlq-replay" });
    try {
      await transport.publish(FIR_TOPIC, toSend);
      replayed = toSend.length;
    } finally {
      await transport.close().catch(() => undefined);
    }
  }
  const filters = { key: o.key ?? null, from_offset: o.fromOffset?.toString() ?? null, to_offset: o.toOffset?.toString() ?? null, dry_run: !!o.dryRun };
  if (!o.dryRun) {
    // ADR-006 D-P4-4: the audit row and its audit.event.v1 (kavach.event_outbox) commit together
    await inAuditTransaction(pool, async (client) => {
      const r = await client.query(
        `INSERT INTO kavach.audit_event (actor_user_id, action, resource, outcome, detail)
         VALUES ($1, 'dlq.replay', 'kafka:cctns.fir.v1.dlq', 'ALLOWED', $2::jsonb) RETURNING audit_id`,
        [o.actor, JSON.stringify({ replayed, skipped, filters })],
      );
      await enqueueKavachAudit(client, { auditId: String(r.rows[0].audit_id), actorUserId: o.actor, action: "dlq.replay", resource: "kafka:cctns.fir.v1.dlq", scopePaths: [], outcome: "ALLOWED" });
    });
  }
  return { replayed, skipped, matched };
}

async function main(): Promise<void> {
  let opts: ReplayOptions;
  try {
    opts = parseReplayArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`usage: replay-dlq.ts --actor <id> [--key <fir_id:version>] [--from-offset n] [--to-offset n] [--dry-run] (${(e as Error).message})`);
    process.exit(2);
  }
  const url = process.env.KAVACH_WORKER_DATABASE_URL || process.env.KAVACH_DATABASE_URL;
  if (!url) {
    console.error("FATAL: KAVACH_WORKER_DATABASE_URL or KAVACH_DATABASE_URL must be set");
    process.exit(1);
  }
  const brokers = (process.env.KAFKA_BROKERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (brokers.length === 0) {
    console.error("FATAL: KAFKA_BROKERS must be set");
    process.exit(1);
  }
  const kafka = createKafka(process.env);
  const pool = createKavachPool(url);
  try {
    const r = await replayDlq(kafka, brokers, pool, opts);
    console.log(JSON.stringify(opts.dryRun ? { dry_run: true, would_replay: r.matched - r.skipped, skipped: r.skipped } : { replayed: r.replayed, skipped: r.skipped }));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`[replay-dlq] FAILED ${(e as Error).message}`);
    process.exit(1);
  });
}
