// kavach-api worker mode (KAVACH_MODE=worker; ADR-K10; LLD FR-009 §8). Runs the CCTNS connector (cursor poller →
// cctns.fir.v1), the enrichment consumer (cctns.fir.v1 → analytics.fir_event) and the job registry, as the DML-only
// login kavach_worker (KAVACH_WORKER_DATABASE_URL, else KAVACH_DATABASE_URL — CAV-B05). Serves only /health and
// /ready on PORT (default 8087). The api mode never starts any of this (INT-CCTNS-CONNECTOR host_process).
import { Partitioners, type Kafka, type Producer } from "kafkajs";
import { assertSecurityConfigAtStartup, logError, logInfo, logWarn } from "@puda/api-core";
import {
  CctnsConnector,
  createCursorPoller,
  createDeadLetterQueue,
  createIdempotentProducer,
  createKafka,
  createRetryHandler,
  ensureTopics,
  resolveConnectorMode,
  type ConnectorMode,
} from "@puda/api-integrations";
import type { KavachConfig } from "./config";
import { createKavachPool } from "./db";
import type { AlertRuleHook } from "./events/alert-hook";
import { alertRuleHook } from "./alerts/rule-hook";
import { alertAutoCloseDays } from "./alerts/auto-close-job";
import { createFirConsumer } from "./events/fir-consumer";
import { checkConnectorInProcess, checkDb, checkKafka, consumerLag } from "./health/readiness";
import { createJobRegistry } from "./worker/job-registry";
import { startHealthServer } from "./worker/health-server";
import { WORKER_JOBS } from "./worker/jobs";
import { evaluationRunTimeoutS } from "./evaluation/watchdog-job";

export interface WorkerConfig {
  kafkaBrokers: string;
  kafkaClientId: string;
  consumerGroup: string;
  connectorMode: ConnectorMode;
  cctnsBaseUrl: string;
  cctnsClientId: string;
  cctnsClientSecret: string;
  pollIntervalMs: number;
}

/**
 * LLD FR-009 §8 step 1. FATAL lines name the variable only. CONNECTOR_MODE_CCTNS=real is refused before any I/O
 * (ENV-CONNECTOR_MODE_CCTNS, ERR-CONNECTOR_NOT_CONFIGURED, BR-G4): no real CCTNS endpoint/credentials exist in this
 * phase, and the worker never falls back to the simulator.
 */
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const connectorMode = resolveConnectorMode("cctns", env);
  if (connectorMode === "real") {
    throw new Error("FATAL: CONNECTOR_NOT_CONFIGURED: CONNECTOR_MODE_CCTNS=real is not available in this phase (no real CCTNS endpoint is configured)");
  }
  const need = (name: string): string => {
    const v = env[name];
    if (!v || !v.trim()) throw new Error(`FATAL: ${name} is required in worker mode`);
    return v.trim();
  };
  alertAutoCloseDays(env); // FR-011 §9.5: ALERT_AUTO_CLOSE_DAYS 1..90 (FATAL names the variable)
  const kafkaBrokers = need("KAFKA_BROKERS");
  const cctnsBaseUrl = need("CCTNS_SIM_BASE_URL");
  if (!/^https?:\/\/[^\s]+$/.test(cctnsBaseUrl)) throw new Error("FATAL: CCTNS_SIM_BASE_URL must be an http(s) URL");
  const cctnsClientId = need("CCTNS_SIM_CLIENT_ID");
  const cctnsClientSecret = need("CCTNS_SIM_CLIENT_SECRET");
  if (cctnsClientSecret.length < 32) throw new Error("FATAL: CCTNS_SIM_CLIENT_SECRET must be at least 32 characters");
  evaluationRunTimeoutS(env); // FR-013 §6.3: FATAL naming EVALUATION_RUN_TIMEOUT_S when out of 300..86400
  const rawInterval = env.CCTNS_POLL_INTERVAL_MS;
  let pollIntervalMs = 5000;
  if (rawInterval !== undefined && rawInterval !== "") {
    if (!/^\d+$/.test(rawInterval.trim()) || Number(rawInterval) < 1000 || Number(rawInterval) > 60000) {
      throw new Error("FATAL: CCTNS_POLL_INTERVAL_MS must be an integer 1000..60000");
    }
    pollIntervalMs = Number(rawInterval);
  }
  return {
    kafkaBrokers,
    kafkaClientId: env.KAFKA_CLIENT_ID || "kavach-api",
    consumerGroup: env.KAFKA_CONSUMER_GROUP || "kavach-enrichment",
    connectorMode,
    cctnsBaseUrl: cctnsBaseUrl.replace(/\/+$/, ""),
    cctnsClientId,
    cctnsClientSecret,
    pollIntervalMs,
  };
}

const log = { info: logInfo, warn: logWarn, error: logError };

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
  /** resolves when the connector, consumer and jobs are running (or start was abandoned by close) */
  started: Promise<void>;
  poller: ReturnType<typeof createCursorPoller>;
}

export async function startWorker(config: KavachConfig, opts: StartWorkerOptions = {}): Promise<WorkerHandle> {
  const env = opts.env ?? process.env;
  const wc = loadWorkerConfig(env); // before any I/O (real mode refused here)
  const pool = createKavachPool(config.kavachDatabaseUrl, env);
  await assertSecurityConfigAtStartup({ appId: "kavach", requiresPlatformLoginUrl: false, dbQuery: (sql) => pool.query(sql) });

  let stopping = false;
  const kafka: Kafka = createKafka({ ...env, KAFKA_BROKERS: wc.kafkaBrokers, KAFKA_CLIENT_ID: wc.kafkaClientId }, { log });
  const connector = new CctnsConnector({ baseUrl: wc.cctnsBaseUrl, clientId: wc.cctnsClientId, clientSecret: wc.cctnsClientSecret, mode: wc.connectorMode });
  const producer: Producer = createIdempotentProducer(kafka);
  const dlqProducer: Producer = kafka.producer({ createPartitioner: Partitioners.DefaultPartitioner });
  const poller = createCursorPoller({
    connector,
    producer,
    pool,
    deadLetter: createDeadLetterQueue({ queryFn: (text, params) => pool.query(text, params) }),
    retry: createRetryHandler({ maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 30000, jitterFactor: 0.5 }),
    intervalMs: wc.pollIntervalMs,
    log,
  });
  const consumer = createFirConsumer({ kafka, pool, connector, dlqProducer, alertHook: opts.alertHook ?? alertRuleHook, log, groupId: wc.consumerGroup });
  const abort = new AbortController();
  const registry = createJobRegistry({ pool, log, signal: abort.signal });

  // 4. health server first, so liveness is observable while Kafka / topics are still coming up
  const health = await startHealthServer(
    config.port,
    {
      db: () => checkDb(pool),
      kafka: () => checkKafka(kafka),
      cctns_connector: () => checkConnectorInProcess(poller.status()),
    },
    { logger: opts.httpLogger ?? true },
  );

  // 3. topics (auto-create is off), 5. producers, consumer, poller, jobs — in the background, so SIGTERM is handled
  // while Kafka is still unreachable (/ready reports kafka: down meanwhile)
  const started = (async () => {
    await untilOk("kafka ensureTopics", () => ensureTopics(kafka), () => stopping);
    await untilOk("kafka producer connect", () => producer.connect(), () => stopping);
    await untilOk("kafka dlq producer connect", () => dlqProducer.connect(), () => stopping);
    // the consumer starts before the poller publishes (its group offsets are initialised first, from_beginning: false)
    await untilOk("kafka consumer start", () => consumer.start(), () => stopping);
    if (stopping) return;
    await poller.start();
    for (const job of WORKER_JOBS) registry.register(job);
    registry.start();
    logInfo("kavach worker started", { connector: "cctns", mode: wc.connectorMode, group: wc.consumerGroup, poll_interval_ms: wc.pollIntervalMs });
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
    poller,
    close: async () => {
      stopping = true;
      clearInterval(lagTimer);
      abort.abort();
      await started;
      await poller.stop().catch(() => undefined); // finishes the running cycle (never between send and cursor update)
      await consumer.stop().catch(() => undefined);
      await registry.stop().catch(() => undefined);
      await producer.disconnect().catch(() => undefined);
      await dlqProducer.disconnect().catch(() => undefined);
      await health.close().catch(() => undefined);
      await pool.end().catch(() => undefined);
    },
  };
}
