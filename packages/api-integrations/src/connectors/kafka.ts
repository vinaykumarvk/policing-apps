// Kafka client factory (LLD FR-009 §4.5; INT-KAFKA-FIR producer config; ADR-K3; DEP-NPM-KAFKAJS).
// Topics are created by the worker (ensureTopics) with the contract partition counts; brokers run with
// KAFKA_AUTO_CREATE_TOPICS_ENABLE=false (FR-007 A-6), so nothing else ever creates them.
import { Kafka, logLevel, type Admin, type LogEntry, type Producer, type ITopicConfig } from "kafkajs";
import { FIR_DLQ_TOPIC, FIR_TOPIC, firPartitioner } from "./cctns-event";

export const KAFKA_RETRY = { retries: 8, initialRetryTime: 300, maxRetryTime: 30000 } as const;

export const FIR_TOPICS: ITopicConfig[] = [
  {
    topic: FIR_TOPIC,
    numPartitions: 3,
    replicationFactor: 1,
    configEntries: [
      { name: "retention.ms", value: "1209600000" },
      { name: "cleanup.policy", value: "delete" },
    ],
  },
  { topic: FIR_DLQ_TOPIC, numPartitions: 1, replicationFactor: 1, configEntries: [{ name: "retention.ms", value: "2592000000" }] },
];

export interface KafkaLog {
  warn: (message: string, fields?: Record<string, unknown>) => void;
  error: (message: string, fields?: Record<string, unknown>) => void;
}

const consoleLog: KafkaLog = {
  warn: (message, fields) => console.warn(JSON.stringify({ level: "warn", message, ...fields })),
  error: (message, fields) => console.error(JSON.stringify({ level: "error", message, ...fields })),
};

export interface CreateKafkaOptions {
  log?: KafkaLog;
  /** overrides KAFKA_RETRY for the client (tests use a short budget) */
  retry?: { retries: number; initialRetryTime?: number; maxRetryTime?: number };
  connectionTimeout?: number;
}

export function kafkaBrokers(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.KAFKA_BROKERS ?? "";
  const brokers = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (brokers.length === 0) throw new Error("FATAL: KAFKA_BROKERS is required");
  return brokers;
}

export function createKafka(env: NodeJS.ProcessEnv = process.env, opts: CreateKafkaOptions = {}): Kafka {
  const log = opts.log ?? consoleLog;
  return new Kafka({
    clientId: env.KAFKA_CLIENT_ID || "kavach-api",
    brokers: kafkaBrokers(env),
    connectionTimeout: opts.connectionTimeout ?? 3000,
    requestTimeout: 30000,
    retry: { ...KAFKA_RETRY, ...(opts.retry ?? {}) },
    logLevel: logLevel.WARN,
    // kafkajs log lines → structured logs; message text and broker/topic metadata only (no payloads)
    logCreator:
      () =>
      ({ namespace, level, log: entry }: LogEntry) => {
        const { message, ...rest } = entry;
        const fields: Record<string, unknown> = { namespace };
        for (const k of ["broker", "topic", "groupId", "error", "retryCount", "retryTime"]) if (k in rest) fields[k] = (rest as Record<string, unknown>)[k];
        if (level === logLevel.ERROR || level === logLevel.NOTHING) log.error(`kafka: ${message}`, fields);
        else log.warn(`kafka: ${message}`, fields);
      },
  });
}

/** Idempotent producer, maxInFlightRequests 1, fir_id partitioner (D-9.3). Send with acks: -1. */
export function createIdempotentProducer(kafka: Kafka, opts: { retry?: CreateKafkaOptions["retry"] } = {}): Producer {
  return kafka.producer({
    idempotent: true,
    maxInFlightRequests: 1,
    createPartitioner: firPartitioner,
    retry: { ...KAFKA_RETRY, ...(opts.retry ?? {}) },
  });
}

/** Creates cctns.fir.v1 (3 partitions) and cctns.fir.v1.dlq (1 partition); existing topics are left as they are. */
export async function ensureTopics(kafka: Kafka): Promise<boolean> {
  const admin: Admin = kafka.admin();
  await admin.connect();
  try {
    const existing = new Set(await admin.listTopics());
    const missing = FIR_TOPICS.filter((t) => !existing.has(t.topic));
    if (missing.length === 0) return false;
    try {
      return await admin.createTopics({ waitForLeaders: true, topics: missing });
    } catch (e) {
      // a concurrent creator won the race: fine
      if (/already exists/i.test(String((e as Error)?.message))) return false;
      throw e;
    }
  } finally {
    await admin.disconnect().catch(() => undefined);
  }
}

/** admin.describeCluster() raced with a timeout. */
export async function kafkaReachable(kafka: Kafka, timeoutMs = 2000): Promise<boolean> {
  const admin = kafka.admin({ retry: { retries: 0 } });
  let timer: NodeJS.Timeout | undefined;
  const attempt = (async () => {
    try {
      await admin.connect();
      await admin.describeCluster();
      return true;
    } catch {
      return false;
    }
  })();
  try {
    return await Promise.race([
      attempt,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    void attempt.finally(() => admin.disconnect().catch(() => undefined));
  }
}
