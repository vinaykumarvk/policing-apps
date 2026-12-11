// kavach-api worker mode (KAVACH_MODE=worker; ADR-K10; LLD FR-009 §8). Runs the enrichment consumer (cctns.fir.v1
// platform envelope → analytics.fir_event; ADR-006 D-P4-2: case-fir is the single CCTNS ingestion point and publishes
// the topic, kavach no longer polls CCTNS) and the job registry, as the DML-only login kavach_worker
// (KAVACH_WORKER_DATABASE_URL, else KAVACH_DATABASE_URL — CAV-B05). Serves only /health and /ready on PORT (default
// 8087). Runner: runKafkaConsumer (EVENT_TRANSPORT=kafka, the default when KAFKA_BROKERS is set); with
// EVENT_TRANSPORT=pubsub the api mode receives the events on its push route instead (buildFirPushConsumer below).
// The FIR detail is still read from the CCTNS API (CCTNS_SIM_BASE_URL; an external read).
import type { FastifyInstance } from "fastify";
import type { Kafka } from "kafkajs";
import type { Pool } from "pg";
import {
  assertSecurityConfigAtStartup,
  kafkaTransport,
  logError,
  logInfo,
  logWarn,
  registerPubSubPush,
  runKafkaConsumer,
  transportFromEnv,
  type EventTransport,
  type PushTokenVerifier,
} from "@puda/api-core";
import { CctnsConnector, FIR_TOPIC, createKafka, ensureTopics, resolveConnectorMode, type ConnectorMode } from "@puda/api-integrations";
import type { KavachConfig } from "./config";
import { createKavachPool } from "./db";
import type { AlertRuleHook } from "./events/alert-hook";
import { alertRuleHook } from "./alerts/rule-hook";
import { alertAutoCloseDays } from "./alerts/auto-close-job";
import { FIR_PUSH_PATH, createFirEventConsumer, type Logger } from "./events/fir-consumer";
import { checkDb, checkKafka, consumerLag, type CheckState } from "./health/readiness";
import { createJobRegistry } from "./worker/job-registry";
import { startHealthServer } from "./worker/health-server";
import { WORKER_JOBS } from "./worker/jobs";
import { evaluationRunTimeoutS } from "./evaluation/watchdog-job";

export interface CctnsReadConfig {
  connectorMode: ConnectorMode;
  cctnsBaseUrl: string;
  cctnsClientId: string;
  cctnsClientSecret: string;
}

export interface WorkerConfig extends CctnsReadConfig {
  kafkaBrokers: string;
  kafkaClientId: string;
  consumerGroup: string;
}

/**
 * CCTNS read access of the FIR consumer (detail fetch). CONNECTOR_MODE_CCTNS=real is refused before any I/O
 * (ENV-CONNECTOR_MODE_CCTNS, ERR-CONNECTOR_NOT_CONFIGURED, BR-G4): no real CCTNS endpoint/credentials exist in this
 * phase, and kavach never falls back to the simulator. FATAL lines name the variable only.
 */
export function loadCctnsReadConfig(env: NodeJS.ProcessEnv = process.env, where = "worker mode"): CctnsReadConfig {
  const connectorMode = resolveConnectorMode("cctns", env);
  if (connectorMode === "real") {
    throw new Error("FATAL: CONNECTOR_NOT_CONFIGURED: CONNECTOR_MODE_CCTNS=real is not available in this phase (no real CCTNS endpoint is configured)");
  }
  const need = (name: string): string => {
    const v = env[name];
    if (!v || !v.trim()) throw new Error(`FATAL: ${name} is required in ${where}`);
    return v.trim();
  };
  const cctnsBaseUrl = need("CCTNS_SIM_BASE_URL");
  if (!/^https?:\/\/[^\s]+$/.test(cctnsBaseUrl)) throw new Error("FATAL: CCTNS_SIM_BASE_URL must be an http(s) URL");
  const cctnsClientId = need("CCTNS_SIM_CLIENT_ID");
  const cctnsClientSecret = need("CCTNS_SIM_CLIENT_SECRET");
  if (cctnsClientSecret.length < 32) throw new Error("FATAL: CCTNS_SIM_CLIENT_SECRET must be at least 32 characters");
  return { connectorMode, cctnsBaseUrl: cctnsBaseUrl.replace(/\/+$/, ""), cctnsClientId, cctnsClientSecret };
}

/** LLD FR-009 §8 step 1. FATAL lines name the variable only. */
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const cctns = loadCctnsReadConfig(env);
  const need = (name: string): string => {
    const v = env[name];
    if (!v || !v.trim()) throw new Error(`FATAL: ${name} is required in worker mode`);
    return v.trim();
  };
  alertAutoCloseDays(env); // FR-011 §9.5: ALERT_AUTO_CLOSE_DAYS 1..90 (FATAL names the variable)
  const transport = (env.EVENT_TRANSPORT ?? "").trim().toLowerCase();
  if (transport !== "" && transport !== "kafka") {
    throw new Error("FATAL: EVENT_TRANSPORT must be kafka in worker mode (with pubsub the api mode receives cctns.fir.v1 on its push route)");
  }
  const kafkaBrokers = need("KAFKA_BROKERS");
  evaluationRunTimeoutS(env); // FR-013 §6.3: FATAL naming EVALUATION_RUN_TIMEOUT_S when out of 300..86400
  return {
    ...cctns,
    kafkaBrokers,
    kafkaClientId: env.KAFKA_CLIENT_ID || "kavach-api",
    consumerGroup: env.KAFKA_CONSUMER_GROUP || "kavach-enrichment",
  };
}

const log: Logger = { info: logInfo, warn: logWarn, error: logError };

function cctnsConnector(c: CctnsReadConfig): CctnsConnector {
  return new CctnsConnector({ baseUrl: c.cctnsBaseUrl, clientId: c.cctnsClientId, clientSecret: c.cctnsClientSecret, mode: c.connectorMode });
}

async function untilOk(label: string, fn: () => Promise<unknown>, stopped: () => boolean): Promise<void> {
  for (let attempt = 0; !stopped(); attempt++) {
    try {
      await fn();
      return;
    } catch (e) {
      const delay = Math.min(30000, 1000 * 2 ** Math.min(attempt, 5));
      logWarn(`${label} failed; retrying`, { attempt: attempt + 1, delay_ms: delay, error: (e as Error).message });
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/**
 * from_beginning: false made durable: a group without a committed offset on a partition starts at the current end of
 * that partition. Recording that position before the runner joins closes the window in which a first-ever (or
 * killed-before-first-commit) consumer would skip messages produced while it was joining.
 */
export async function initGroupOffsets(kafka: Kafka, groupId: string): Promise<void> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const committed = await admin.fetchOffsets({ groupId, topics: [FIR_TOPIC] });
    const parts = committed.find((t) => t.topic === FIR_TOPIC)?.partitions ?? [];
    const missing = parts.filter((p) => p.offset === "-1" || p.offset === "");
    if (missing.length === 0) return;
    const ends = await admin.fetchTopicOffsets(FIR_TOPIC);
    const end = new Map(ends.map((e) => [e.partition, e.high]));
    try {
      await admin.setOffsets({ groupId, topic: FIR_TOPIC, partitions: missing.map((p) => ({ partition: p.partition, offset: end.get(p.partition) ?? "0" })) });
    } catch {
      // the group is active (another worker): its members commit; nothing to initialise
    }
  } finally {
    await admin.disconnect().catch(() => undefined);
  }
}

/**
 * api mode with EVENT_TRANSPORT=pubsub (D-P4-2): mounts the cctns.fir.v1 push route on `app`, consuming with the
 * worker database login (KAVACH_WORKER_DATABASE_URL, else KAVACH_DATABASE_URL), DLQ on the Pub/Sub transport and the
 * push token checked against INTERNAL_OIDC_AUDIENCE. Returns null (nothing mounted) for any other transport.
 */
export function buildFirPushConsumer(
  app: FastifyInstance,
  opts: { env?: NodeJS.ProcessEnv; alertHook?: AlertRuleHook; verifyToken?: PushTokenVerifier; dlq?: EventTransport; pool?: Pool } = {},
): { path: string; pool: Pool; close(): Promise<void> } | null {
  const env = opts.env ?? process.env;
  if ((env.EVENT_TRANSPORT ?? "").trim().toLowerCase() !== "pubsub") return null;
  const audience = (env.INTERNAL_OIDC_AUDIENCE ?? "").trim();
  if (!audience) throw new Error("FATAL: INTERNAL_OIDC_AUDIENCE is required when EVENT_TRANSPORT=pubsub");
  const cctns = loadCctnsReadConfig(env, "api mode with EVENT_TRANSPORT=pubsub");
  const url = env.KAVACH_WORKER_DATABASE_URL || env.KAVACH_DATABASE_URL || "";
  if (!opts.pool && !url) throw new Error("FATAL: KAVACH_WORKER_DATABASE_URL is required when EVENT_TRANSPORT=pubsub");
  const pool = opts.pool ?? createKavachPool(url, env);
  const dlq = opts.dlq ?? transportFromEnv(env);
  const consumer = createFirEventConsumer({ pool, connector: cctnsConnector(cctns), dlq, alertHook: opts.alertHook ?? alertRuleHook, log });
  registerPubSubPush(app, consumer, { path: FIR_PUSH_PATH, audience, ...(opts.verifyToken ? { verifyToken: opts.verifyToken } : {}) });
  logInfo("kavach cctns.fir.v1 push route registered", { path: FIR_PUSH_PATH, consumer: consumer.name });
  return {
    path: FIR_PUSH_PATH,
    pool,
    close: async () => {
      if (!opts.dlq) await dlq.close().catch(() => undefined);
      if (!opts.pool) await pool.end().catch(() => undefined);
    },
  };
}

export interface StartWorkerOptions {
  env?: NodeJS.ProcessEnv;
  /** FR-011 alert-rule hook (LLD FR-011 §9.1, D-10); default alertRuleHook (tests inject stubs) */
  alertHook?: AlertRuleHook;
  /** Fastify request logging of the health server (default true; in-process tests pass false) */
  httpLogger?: boolean;
}

export interface WorkerHandle {
  close: () => Promise<void>;
  /** bound health-server port (PORT, or the ephemeral one) */
  port: number;
  /** resolves when the consumer and jobs are running (or start was abandoned by close) */
  started: Promise<void>;
}

export async function startWorker(config: KavachConfig, opts: StartWorkerOptions = {}): Promise<WorkerHandle> {
  const env = opts.env ?? process.env;
  const wc = loadWorkerConfig(env); // before any I/O (real mode refused here)
  const pool = createKavachPool(config.kavachDatabaseUrl, env);
  await assertSecurityConfigAtStartup({ appId: "kavach", requiresPlatformLoginUrl: false, dbQuery: (sql) => pool.query(sql) });

  let stopping = false;
  let running = false;
  const brokers = wc.kafkaBrokers.split(",").map((s) => s.trim()).filter(Boolean);
  const kafka: Kafka = createKafka({ ...env, KAFKA_BROKERS: wc.kafkaBrokers, KAFKA_CLIENT_ID: wc.kafkaClientId }, { log });
  const dlq = kafkaTransport({ brokers, clientId: `${wc.kafkaClientId}-dlq` });
  const consumer = createFirEventConsumer({ pool, connector: cctnsConnector(wc), dlq, alertHook: opts.alertHook ?? alertRuleHook, log });
  const abort = new AbortController();
  const registry = createJobRegistry({ pool, log, signal: abort.signal });
  let runner: { stop(): Promise<void> } | null = null;

  // 4. health server first, so liveness is observable while Kafka / topics are still coming up
  const health = await startHealthServer(
    config.port,
    {
      db: () => checkDb(pool),
      kafka: () => checkKafka(kafka),
      fir_consumer: (): CheckState => (running ? "up" : "down"),
    },
    { logger: opts.httpLogger ?? true },
  );

  // 3. topics (auto-create is off), 5. consumer, jobs — in the background, so SIGTERM is handled while Kafka is still
  // unreachable (/ready reports kafka: down meanwhile)
  const started = (async () => {
    await untilOk("kafka ensureTopics", () => ensureTopics(kafka), () => stopping);
    await untilOk("kafka consumer offsets", () => initGroupOffsets(kafka, wc.consumerGroup), () => stopping);
    await untilOk(
      "kafka consumer start",
      async () => {
        if (stopping) return;
        runner = await runKafkaConsumer(consumer, { brokers, groupId: wc.consumerGroup, topics: [FIR_TOPIC], clientId: wc.kafkaClientId, fromBeginning: false, logger: log });
      },
      () => stopping,
    );
    if (stopping) return;
    running = true;
    for (const job of WORKER_JOBS) registry.register(job);
    registry.start();
    logInfo("kavach worker started", { consumer: consumer.name, topic: FIR_TOPIC, mode: wc.connectorMode, group: wc.consumerGroup });
  })().catch((e) => logError("kavach worker start failed", { error: (e as Error).message }));

  const lagTimer = setInterval(() => {
    consumerLag(kafka, pool, wc.consumerGroup)
      .then((l) => logInfo("METRIC", { metric: "kavach_consumer_lag", lag_messages: l.lagMessages, lag_seconds: l.consumerLagSeconds, dlq_size: l.dlqSize }))
      .catch(() => undefined);
  }, 60_000);
  lagTimer.unref();

  return {
    port: (health.server.address() as { port: number }).port,
    started,
    close: async () => {
      stopping = true;
      clearInterval(lagTimer);
      abort.abort();
      await started;
      running = false;
      const r = runner as { stop(): Promise<void> } | null;
      await r?.stop().catch(() => undefined); // an in-flight message finishes or stays uncommitted (redelivered)
      await registry.stop().catch(() => undefined);
      await dlq.close().catch(() => undefined);
      await health.close().catch(() => undefined);
      await pool.end().catch(() => undefined);
    },
  };
}
