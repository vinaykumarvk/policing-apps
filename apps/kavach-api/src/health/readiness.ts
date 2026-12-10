// Readiness checks shared by api and worker mode (LLD FR-009 §9; API-HEALTH-002 ReadyResponse).
import type { Kafka } from "kafkajs";
import type { Pool } from "pg";
import { FIR_DLQ_TOPIC, FIR_TOPIC, kafkaReachable } from "@puda/api-integrations";

export type CheckState = "up" | "down" | "degraded" | "skipped";

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p.catch(() => fallback),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** SELECT 1, 2 s timeout → up | down */
export async function checkDb(pool: Pick<Pool, "query">): Promise<CheckState> {
  return withTimeout(pool.query("SELECT 1").then(() => "up" as const), 2000, "down" as const);
}

/** kafkaReachable → up | down */
export async function checkKafka(kafka: Kafka): Promise<CheckState> {
  return (await kafkaReachable(kafka, 2000)) ? "up" : "down";
}

/** ReadyResponse: DB down is the only 503. */
export function overall(checks: Record<string, CheckState>): { status: "ok" | "degraded" | "down"; http: 200 | 503 } {
  if (checks.db === "down") return { status: "down", http: 503 };
  const impaired = Object.entries(checks).some(([k, v]) => k !== "db" && (v === "down" || v === "degraded"));
  return impaired ? { status: "degraded", http: 200 } : { status: "ok", http: 200 };
}

/** FR-011 kavachDataQuality input: consumer lag (messages + seconds) and DLQ size; Kafka unreachable → nulls. */
export async function consumerLag(
  kafka: Kafka,
  pool: Pick<Pool, "query">,
  groupId: string,
): Promise<{ lagMessages: number | null; consumerLagSeconds: number | null; dlqSize: number | null }> {
  const admin = kafka.admin({ retry: { retries: 0 } });
  try {
    await withTimeout(admin.connect(), 2000, undefined);
    const [committed, ends, dlq] = await Promise.all([
      admin.fetchOffsets({ groupId, topics: [FIR_TOPIC] }),
      admin.fetchTopicOffsets(FIR_TOPIC),
      admin.fetchTopicOffsets(FIR_DLQ_TOPIC),
    ]);
    const c = new Map((committed.find((t) => t.topic === FIR_TOPIC)?.partitions ?? []).map((p) => [p.partition, BigInt(p.offset === "-1" ? "0" : p.offset)]));
    let lag = 0n;
    for (const e of ends) {
      const d = BigInt(e.high) - (c.get(e.partition) ?? BigInt(e.low));
      if (d > 0n) lag += d;
    }
    const dlqSize = dlq.reduce((n, e) => n + Number(BigInt(e.high) - BigInt(e.low)), 0);
    let lagSeconds: number | null = 0;
    if (lag > 0n) {
      const r = await pool.query("SELECT EXTRACT(EPOCH FROM now() - max(enriched_at))::float8 AS s FROM analytics.fir_event");
      lagSeconds = r.rows[0]?.s ?? null;
    }
    return { lagMessages: Number(lag), consumerLagSeconds: lagSeconds, dlqSize };
  } catch {
    return { lagMessages: null, consumerLagSeconds: null, dlqSize: null };
  } finally {
    await admin.disconnect().catch(() => undefined);
  }
}
