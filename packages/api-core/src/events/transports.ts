// ADR-006 D-P4-1 (OD-1): pluggable relay transports. Kafka locally, in CI and on-prem; Google Pub/Sub on the cloud;
// memory for tests. The message key / Pub/Sub ordering key is the topic's catalogue key value, so per-key order holds.
import { Kafka, Partitioners, logLevel, type Admin, type Producer, type IHeaders } from "kafkajs";
import { PubSub, type Topic } from "@google-cloud/pubsub";

export interface EventMessage {
  key: string;
  orderingKey: string;
  value: Buffer;
  headers: Record<string, string>;
}

export interface EventTransport {
  /** messaging.system of the relay's PRODUCER spans (D-P7-2): "kafka" | "gcp_pubsub" | "memory". */
  readonly system?: string;
  publish(topic: string, messages: EventMessage[]): Promise<void>;
  ensureTopics(topics: string[]): Promise<void>;
  close(): Promise<void>;
}

// ---- memory ------------------------------------------------------------------------------------------------------

export interface PublishedMessage extends EventMessage {
  topic: string;
}

/** Return an Error (or throw) to fail the publish of that message; return undefined to accept it. */
export type MemoryFailure = (topic: string, message: EventMessage) => Error | string | undefined | void;

export interface MemoryTransport extends EventTransport {
  /** Every message accepted, in publish order. */
  readonly published: PublishedMessage[];
  /** Topics passed to ensureTopics. */
  readonly topics: Set<string>;
  /** Injects (or with null clears) a publish failure. */
  setFailure(fail: MemoryFailure | Error | null): void;
}

export function memoryTransport(opts: { fail?: MemoryFailure | Error; system?: string } = {}): MemoryTransport {
  const published: PublishedMessage[] = [];
  const topics = new Set<string>();
  let fail: MemoryFailure | Error | null = opts.fail ?? null;
  return {
    system: opts.system ?? "memory",
    published,
    topics,
    setFailure(f) {
      fail = f;
    },
    async publish(topic, messages) {
      for (const m of messages) {
        if (fail instanceof Error) throw fail;
        const r = fail ? fail(topic, m) : undefined;
        if (r) throw r instanceof Error ? r : new Error(r);
        published.push({ topic, key: m.key, orderingKey: m.orderingKey, value: m.value, headers: { ...m.headers } });
      }
    },
    async ensureTopics(ts) {
      for (const t of ts) topics.add(t);
    },
    async close() {},
  };
}

// ---- kafka -------------------------------------------------------------------------------------------------------

export interface KafkaTransportOptions {
  brokers: string[];
  clientId: string;
  /** Partitions for topics created by ensureTopics (default 3; <topic>.dlq gets 1). */
  numPartitions?: number;
  replicationFactor?: number;
  retry?: { retries: number; initialRetryTime?: number; maxRetryTime?: number };
  connectionTimeout?: number;
}

const KAFKA_RETRY = { retries: 8, initialRetryTime: 300, maxRetryTime: 30000 };

export function createKafkaClient(opts: { brokers: string[]; clientId: string; retry?: KafkaTransportOptions["retry"]; connectionTimeout?: number }): Kafka {
  return new Kafka({
    clientId: opts.clientId,
    brokers: opts.brokers,
    connectionTimeout: opts.connectionTimeout ?? 3000,
    requestTimeout: 30000,
    retry: { ...KAFKA_RETRY, ...(opts.retry ?? {}) },
    logLevel: logLevel.ERROR,
  });
}

/** Creates the missing ones of `topics` (existing topics are left as they are; a concurrent creator is fine). */
export async function createMissingKafkaTopics(admin: Admin, topics: string[], numPartitions = 3, replicationFactor = 1): Promise<void> {
  const existing = new Set(await admin.listTopics());
  const missing = [...new Set(topics)].filter((t) => !existing.has(t));
  if (missing.length === 0) return;
  try {
    await admin.createTopics({
      waitForLeaders: true,
      topics: missing.map((topic) => ({ topic, numPartitions: topic.endsWith(".dlq") ? 1 : numPartitions, replicationFactor })),
    });
  } catch (e) {
    if (!/already exists/i.test(String((e as Error)?.message))) throw e;
  }
}

/** kafkajs idempotent producer (maxInFlightRequests 1), acks -1; message key = ordering key. */
export function kafkaTransport(opts: KafkaTransportOptions): EventTransport {
  const kafka = createKafkaClient(opts);
  let producer: Producer | undefined;
  let connecting: Promise<Producer> | undefined;
  const connected = (): Promise<Producer> => {
    if (producer) return Promise.resolve(producer);
    if (!connecting) {
      const p = kafka.producer({
        idempotent: true,
        maxInFlightRequests: 1,
        createPartitioner: Partitioners.DefaultPartitioner,
        retry: { ...KAFKA_RETRY, ...(opts.retry ?? {}) },
      });
      connecting = p.connect().then(
        () => (producer = p),
        (e) => {
          connecting = undefined;
          throw e;
        },
      );
    }
    return connecting;
  };
  return {
    system: "kafka",
    async publish(topic, messages) {
      if (messages.length === 0) return;
      const p = await connected();
      await p.send({
        topic,
        acks: -1,
        messages: messages.map((m) => ({ key: m.key, value: m.value, headers: { ...m.headers } as IHeaders })),
      });
    },
    async ensureTopics(topics) {
      const admin = kafka.admin();
      await admin.connect();
      try {
        await createMissingKafkaTopics(admin, topics, opts.numPartitions ?? 3, opts.replicationFactor ?? 1);
      } finally {
        await admin.disconnect().catch(() => undefined);
      }
    },
    async close() {
      const p = producer ?? (connecting ? await connecting.catch(() => undefined) : undefined);
      producer = undefined;
      connecting = undefined;
      if (p) await p.disconnect();
    },
  };
}

// ---- pub/sub -----------------------------------------------------------------------------------------------------

export interface PubSubTransportOptions {
  projectId: string;
}

const GRPC_ALREADY_EXISTS = 6;

/** @google-cloud/pubsub (honours PUBSUB_EMULATOR_HOST); orderingKey = ordering key, attributes = the Kafka headers. */
export function pubsubTransport(opts: PubSubTransportOptions): EventTransport {
  const pubsub = new PubSub({ projectId: opts.projectId });
  const topics = new Map<string, Topic>();
  const topicOf = (name: string): Topic => {
    let t = topics.get(name);
    if (!t) {
      t = pubsub.topic(name, { messageOrdering: true });
      topics.set(name, t);
    }
    return t;
  };
  return {
    system: "gcp_pubsub",
    async publish(topic, messages) {
      const t = topicOf(topic);
      for (const m of messages) {
        try {
          await t.publishMessage({ data: m.value, orderingKey: m.orderingKey, attributes: { ...m.headers } });
        } catch (e) {
          // A failed ordered publish pauses the key; resume so the relay's next sweep can retry it in order.
          if (m.orderingKey) t.resumePublishing(m.orderingKey);
          throw e;
        }
      }
    },
    async ensureTopics(names) {
      for (const name of new Set(names)) {
        const [exists] = await pubsub.topic(name).exists();
        if (exists) continue;
        try {
          await pubsub.createTopic(name);
        } catch (e) {
          if ((e as { code?: number })?.code !== GRPC_ALREADY_EXISTS) throw e;
        }
      }
    },
    async close() {
      for (const t of topics.values()) await t.flush().catch(() => undefined);
      topics.clear();
      await pubsub.close();
    },
  };
}

// ---- env ---------------------------------------------------------------------------------------------------------

/** EVENT_TRANSPORT=kafka (KAFKA_BROKERS, KAFKA_CLIENT_ID) | pubsub (PUBSUB_PROJECT_ID) | memory. */
export function transportFromEnv(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): EventTransport {
  const kind = (env.EVENT_TRANSPORT ?? "").trim().toLowerCase();
  switch (kind) {
    case "kafka": {
      const brokers = (env.KAFKA_BROKERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (brokers.length === 0) throw new Error("FATAL: EVENT_TRANSPORT=kafka requires KAFKA_BROKERS");
      return kafkaTransport({ brokers, clientId: env.KAFKA_CLIENT_ID || "puda-events" });
    }
    case "pubsub": {
      const projectId = (env.PUBSUB_PROJECT_ID ?? "").trim();
      if (!projectId) throw new Error("FATAL: EVENT_TRANSPORT=pubsub requires PUBSUB_PROJECT_ID");
      return pubsubTransport({ projectId });
    }
    case "memory":
      return memoryTransport();
    default:
      throw new Error(`FATAL: EVENT_TRANSPORT must be kafka, pubsub or memory (got ${kind ? JSON.stringify(kind) : "nothing"})`);
  }
}
