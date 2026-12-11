// entity-registry test environment: the migrated entity_registry database (ENTITY_DATABASE_URL), a real Kafka broker
// (KAFKA_BROKERS), a fingerprinter keyed with a key generated per run (G-P5-005: never a committed key), observation
// envelopes built by the api-core chassis, platform test tokens and outbox readers.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { expect } from "vitest";
import {
  buildObservationEnvelope,
  createFingerprinter,
  ensureTestPlatformKey,
  memoryTransport,
  mintTestAccessToken,
  type FingerprintInput,
  type PlatformEventEnvelope,
} from "@puda/api-core";
import { buildRegistryApp } from "../app";
import { createObservationConsumer } from "../consumer";
import { loadStationPaths } from "../scope";

export function testEnv(): { url: string; brokers: string[] } {
  const url = process.env.ENTITY_DATABASE_URL;
  const brokers = process.env.KAFKA_BROKERS;
  expect(url, "ENTITY_DATABASE_URL is not set: run the suite through docs/spec/pipeline-adr006-p5/checks/testdb.sh entity-registry").toBeTruthy();
  expect(brokers, "KAFKA_BROKERS is not set: run the suite through docs/spec/pipeline-adr006-p5/checks/testdb.sh entity-registry").toBeTruthy();
  return { url: url as string, brokers: (brokers as string).split(",").map((b) => b.trim()).filter(Boolean) };
}

export function newPool(max = 6): pg.Pool {
  const p = new pg.Pool({ connectionString: testEnv().url, max });
  p.on("error", () => undefined);
  return p;
}

export async function resetRegistry(pool: pg.Pool): Promise<void> {
  await pool.query(
    `TRUNCATE entity_registry.merge_record, entity_registry.pair_suppression, entity_registry.merge_candidate, entity_registry.entity_member,
       entity_registry.observation, entity_registry.entity, entity_registry.audit_event, entity_registry.event_outbox, entity_registry.event_consumed`,
  );
}

export const STATIONS = loadStationPaths();
const stationList = [...STATIONS.entries()];
/** Two stations in different districts (third path segment). */
export const PS_A = stationList[0];
export const PS_B = stationList.find(([, p]) => p.split(".")[2] !== PS_A[1].split(".")[2])!;
export const DIST_A = PS_A[1].split(".").slice(0, 3).join(".");

export const FP_KEY_ID = "test-k1";
export const fingerprinter = createFingerprinter({ key: `test-${randomBytes(24).toString("hex")}`, keyId: FP_KEY_ID });

export interface Rec {
  service: "case-fir" | "dopams" | "social-media";
  recordId: string;
  nodes: string[];
  input: FingerprintInput;
}

export function observation(r: Rec, version = 1, status: "active" | "withdrawn" = "active", extra: Partial<FingerprintInput> = {}): PlatformEventEnvelope {
  return buildObservationEnvelope({
    producer: r.service,
    sourceRef: { service: r.service, record_id: r.recordId },
    recordVersion: version,
    status,
    fingerprints: fingerprinter.fingerprints({ ...r.input, ...extra }),
    keyId: FP_KEY_ID,
    scope: { tenant: "ap-police", nodes: r.nodes },
    correlationId: randomBytes(16).toString("hex"),
    actor: { sub: r.service, kind: "service" },
  }) as unknown as PlatformEventEnvelope;
}

/** A consumer on the test database whose DLQ is in memory. */
export function testConsumer(pool: pg.Pool) {
  const dlq = memoryTransport();
  const consumer = createObservationConsumer({ pool, dlq, stations: STATIONS, logger: { warn: () => undefined, error: () => undefined }, maxAttempts: 1 });
  return { consumer, dlq, observe: (r: Rec, version = 1, status: "active" | "withdrawn" = "active", extra: Partial<FingerprintInput> = {}) => consumer.handleMessage(Buffer.from(JSON.stringify(observation(r, version, status, extra)))) };
}

export async function testApp(pool: pg.Pool, sweep: () => Promise<null> = async () => null) {
  await ensureTestPlatformKey();
  return buildRegistryApp({
    pool,
    internalAudience: "https://entity-registry.test.invalid",
    sweep,
    pushConsumer: null,
    readiness: { consumerRunning: null, relayReady: null },
    verifyToken: async () => {
      throw new Error("no OIDC in tests");
    },
    logger: false,
  });
}

export function token(roles: string[], nodes: string[] = ["ap"], user = "officer.one", audience = "entity-registry"): Promise<string> {
  return mintTestAccessToken({ audience, sub: `user-${user}`, username: user, roles, tenant: "ap-police", nodes });
}

export async function outbox(pool: pg.Pool, topic: string): Promise<PlatformEventEnvelope[]> {
  const r = await pool.query<{ envelope: PlatformEventEnvelope }>(`SELECT envelope FROM entity_registry.event_outbox WHERE topic = $1 ORDER BY id`, [topic]);
  return r.rows.map((x) => x.envelope);
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs: number, label = "condition", intervalMs = 200): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}${last ? ` (last error: ${(last as Error).message})` : ""}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
