// dopams consumer of forensic.finding.v1 (ADR-006 D-P4-3; catalogue 1.3.0 schemas/topics/forensic.finding.v1.json).
// api-core createEventConsumer "dopams-forensic-finding": one transaction marks (consumer, topic, event_key) consumed in
// public.event_consumed and upserts forensic_finding_link; a duplicate delivery is skipped, a later row_version of the
// same finding updates the row (an older one never overwrites a newer one). The dopams case is resolved by the case
// reference when it exists. Runners: Kafka (EVENT_TRANSPORT=kafka, in the dopams process) or the Pub/Sub push route
// (EVENT_TRANSPORT=pubsub, OIDC-verified for INTERNAL_OIDC_AUDIENCE).
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import {
  createEventConsumer,
  logError,
  logInfo,
  logWarn,
  registerPubSubPush,
  runKafkaConsumer,
  transportFromEnv,
  type EventConsumer,
  type EventLogger,
  type EventTransport,
  type PlatformEventEnvelope,
  type PushTokenVerifier,
} from "@puda/api-core";

export const FINDING_TOPIC = "forensic.finding.v1";
export const FINDING_TOPICS = [FINDING_TOPIC, `${FINDING_TOPIC}.dlq`];
export const FINDING_CONSUMER = "dopams-forensic-finding";
export const FINDING_PUSH_PATH = "/internal/pubsub/forensic.finding.v1";
export const DOPAMS_EVENT_SCHEMA = "public";

const log: EventLogger = { warn: logWarn, error: logError };

interface FindingData {
  finding_id: string;
  case_id: string;
  case_number?: string;
  dopams_case_ref?: string | null;
  finding_type: string;
  severity: string;
  confidence: number | null;
  state: string;
}

/** The row version carried in event_key <finding_id>:<row_version>. */
export function rowVersionOf(eventKey: string): number {
  const n = Number(eventKey.slice(eventKey.lastIndexOf(":") + 1));
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** Stores one forensic.finding.v1 (runs inside the consumer's transaction). */
export async function storeFindingLink(envelope: PlatformEventEnvelope, client: PoolClient): Promise<void> {
  const d = envelope.data as unknown as FindingData;
  const ref = d.dopams_case_ref ?? null;
  const resolved = ref
    ? await client.query<{ case_id: string }>(
        `SELECT case_id FROM dopams_case WHERE case_number = $1 OR case_id::text = $1 ORDER BY (case_number = $1) DESC LIMIT 1`,
        [ref],
      )
    : { rows: [] as Array<{ case_id: string }> };
  await client.query(
    `INSERT INTO forensic_finding_link
       (finding_id, forensic_case_id, case_number, dopams_case_ref, dopams_case_id, finding_type, severity, confidence, state, row_version, event_id, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
     ON CONFLICT (finding_id) DO UPDATE SET
       forensic_case_id = EXCLUDED.forensic_case_id, case_number = EXCLUDED.case_number,
       dopams_case_ref = EXCLUDED.dopams_case_ref, dopams_case_id = EXCLUDED.dopams_case_id,
       finding_type = EXCLUDED.finding_type, severity = EXCLUDED.severity, confidence = EXCLUDED.confidence,
       state = EXCLUDED.state, row_version = EXCLUDED.row_version, event_id = EXCLUDED.event_id, received_at = now()
     WHERE forensic_finding_link.row_version < EXCLUDED.row_version`,
    [
      d.finding_id,
      d.case_id,
      d.case_number ?? null,
      ref,
      resolved.rows[0]?.case_id ?? null,
      d.finding_type,
      d.severity,
      d.confidence ?? null,
      d.state,
      rowVersionOf(envelope.event_key),
      envelope.event_id,
    ],
  );
}

export function createForensicFindingConsumer(opts: { pool: Pick<Pool, "connect">; dlq: EventTransport; logger?: EventLogger }): EventConsumer {
  return createEventConsumer({
    consumer: FINDING_CONSUMER,
    pool: opts.pool,
    schema: DOPAMS_EVENT_SCHEMA,
    dlq: opts.dlq,
    logger: opts.logger ?? log,
    handle: storeFindingLink,
  });
}

/** EVENT_TRANSPORT, lower-cased ("" when unset). */
export function eventTransportKind(env: NodeJS.ProcessEnv = process.env): string {
  return (env.EVENT_TRANSPORT ?? "").trim().toLowerCase();
}

/**
 * EVENT_TRANSPORT=pubsub: mounts the forensic.finding.v1 push route on `app` (the path must be a public route of the
 * platform-auth hook; the route checks the Google OIDC token itself). Returns null (nothing mounted) otherwise.
 */
export function registerForensicFindingPush(
  app: FastifyInstance,
  opts: { pool: Pick<Pool, "connect">; env?: NodeJS.ProcessEnv; verifyToken?: PushTokenVerifier; dlq?: EventTransport },
): { path: string; close(): Promise<void> } | null {
  const env = opts.env ?? process.env;
  if (eventTransportKind(env) !== "pubsub") return null;
  const audience = (env.INTERNAL_OIDC_AUDIENCE ?? "").trim();
  if (!audience) throw new Error("FATAL: INTERNAL_OIDC_AUDIENCE is required when EVENT_TRANSPORT=pubsub");
  const dlq = opts.dlq ?? transportFromEnv(env);
  const consumer = createForensicFindingConsumer({ pool: opts.pool, dlq });
  registerPubSubPush(app, consumer, { path: FINDING_PUSH_PATH, audience, ...(opts.verifyToken ? { verifyToken: opts.verifyToken } : {}) });
  logInfo("dopams forensic.finding.v1 push route registered", { path: FINDING_PUSH_PATH, consumer: FINDING_CONSUMER });
  return {
    path: FINDING_PUSH_PATH,
    close: async () => {
      if (!opts.dlq) await dlq.close().catch(() => undefined);
    },
  };
}

/**
 * EVENT_TRANSPORT=kafka: runs the consumer in the dopams process (group dopams-forensic-finding). Topics first
 * (auto-create is off), retried in the background until it works or stop(); never throws. null for other transports.
 */
export function startForensicFindingKafkaRunner(opts: { pool: Pick<Pool, "connect">; env?: NodeJS.ProcessEnv }): { stop(): Promise<void> } | null {
  const env = opts.env ?? process.env;
  if (eventTransportKind(env) !== "kafka") return null;
  const brokers = (env.KAFKA_BROKERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (brokers.length === 0) throw new Error("FATAL: EVENT_TRANSPORT=kafka requires KAFKA_BROKERS");
  const dlq = transportFromEnv(env);
  const consumer = createForensicFindingConsumer({ pool: opts.pool, dlq });
  let stopping = false;
  let runner: { stop(): Promise<void> } | null = null;
  const started = (async () => {
    for (let attempt = 0; !stopping; attempt++) {
      try {
        await dlq.ensureTopics(FINDING_TOPICS);
        runner = await runKafkaConsumer(consumer, { brokers, groupId: FINDING_CONSUMER, topics: [FINDING_TOPIC], clientId: `${FINDING_CONSUMER}-consumer`, fromBeginning: true, logger: log });
        if (stopping) await runner.stop().catch(() => undefined);
        else logInfo("dopams forensic.finding.v1 consumer started", { consumer: FINDING_CONSUMER, topic: FINDING_TOPIC });
        return;
      } catch (e) {
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
        logWarn("dopams forensic.finding.v1 consumer start failed; retrying", { attempt: attempt + 1, delay_ms: delay, error: (e as Error).message });
        await new Promise((r) => setTimeout(r, delay).unref?.());
      }
    }
  })().catch((e) => logError("dopams forensic.finding.v1 consumer start failed", { error: (e as Error).message }));
  return {
    async stop() {
      stopping = true;
      await started;
      await runner?.stop().catch(() => undefined);
      await dlq.close().catch(() => undefined);
    },
  };
}
