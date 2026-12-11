// read-side test environment: the migrated read_side database (READSIDE_DATABASE_URL), a real Kafka broker
// (KAFKA_BROKERS), catalogue-validated envelopes for the five consumed topics (observations built by the api-core
// chassis with a fingerprinter keyed per run — G-P5-005: never a committed key), platform test tokens for audience
// read-models and an outbox reader.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { expect } from "vitest";
import {
  buildEnvelope,
  buildObservationEnvelope,
  createFingerprinter,
  ensureTestPlatformKey,
  memoryTransport,
  mintTestAccessToken,
  type PlatformEventEnvelope,
} from "@puda/api-core";
import { buildReadSideApp } from "../app";
import { createReadSideConsumers } from "../consumer";
import { loadStationPaths } from "../scope";

export function testEnv(): { url: string; brokers: string[] } {
  const url = process.env.READSIDE_DATABASE_URL;
  const brokers = process.env.KAFKA_BROKERS;
  expect(url, "READSIDE_DATABASE_URL is not set: run the suite through docs/spec/pipeline-adr006-p5/checks/testdb.sh read-side").toBeTruthy();
  expect(brokers, "KAFKA_BROKERS is not set: run the suite through docs/spec/pipeline-adr006-p5/checks/testdb.sh read-side").toBeTruthy();
  return { url: url as string, brokers: (brokers as string).split(",").map((b) => b.trim()).filter(Boolean) };
}

export function newPool(max = 6): pg.Pool {
  const p = new pg.Pool({ connectionString: testEnv().url, max });
  p.on("error", () => undefined);
  return p;
}

export async function resetReadSide(pool: pg.Pool): Promise<void> {
  await pool.query(
    `TRUNCATE read_side.person_case, read_side.person_record, read_side.entity_member, read_side.entity_view, read_side.entity_link,
       read_side.finding_view, read_side.case_view, read_side.search_document, read_side.event_outbox, read_side.event_consumed`,
  );
}

export const STATIONS = loadStationPaths();
const stationList = [...STATIONS.entries()];
/** Two stations in different districts (third path segment): [ps_cd, path]. */
export const PS_A = stationList[0];
export const PS_B = stationList.find(([, p]) => p.split(".")[2] !== PS_A[1].split(".")[2])!;
export const DIST_A = PS_A[1].split(".").slice(0, 3).join(".");
export const DIST_B = PS_B[1].split(".").slice(0, 3).join(".");

const corr = () => randomBytes(16).toString("hex");
const svc = (sub: string) => ({ sub, kind: "service" as const });
const asEnv = (e: unknown) => e as PlatformEventEnvelope;

export function firEvent(firId: number, ps: readonly [string, string], version: number, seq = version): PlatformEventEnvelope {
  return asEnv(
    buildEnvelope({
      topic: "cctns.fir.v1",
      producer: "case-fir",
      eventKey: `${firId}:${version}`,
      data: {
        fir_id: firId,
        record_version: version,
        change_seq: seq,
        change_type: version === 1 ? "INSERT" : "UPDATE",
        fir_reg_num: `${ps[0]}/2026/${firId}`,
        ps_cd: ps[0],
        changed_at: new Date().toISOString(),
        source: { connector: "cctns", mode: "simulator" },
      },
      actor: svc("case-fir"),
      scope: { tenant: "ap-police", nodes: [`ps:${ps[0]}`] },
      correlationId: corr(),
    }),
  );
}

export function findingEvent(
  i: { findingId?: string; firId?: number; caseNumber: string; type?: string; state?: string; version?: number; nodes: string[] },
): PlatformEventEnvelope {
  const findingId = i.findingId ?? randomUUID();
  return asEnv(
    buildEnvelope({
      topic: "forensic.finding.v1",
      producer: "forensic",
      eventKey: `${findingId}:${i.version ?? 1}`,
      data: {
        finding_id: findingId,
        case_id: randomUUID(),
        case_number: i.caseNumber,
        dopams_case_ref: null,
        ...(i.firId !== undefined ? { fir_id: i.firId } : {}),
        finding_type: i.type ?? "test_finding",
        severity: "high",
        confidence: 0.9,
        state: i.state ?? "CONFIRMED",
      },
      actor: svc("forensic"),
      scope: { tenant: "ap-police", nodes: i.nodes },
      correlationId: corr(),
    }),
  );
}

export const fingerprinter = createFingerprinter({ key: `test-${randomBytes(24).toString("hex")}`, keyId: "test-k1" });

export function observedEvent(
  i: { service: "case-fir" | "dopams" | "social-media"; recordId: string; version?: number; status?: "active" | "withdrawn"; nodes: string[]; firId?: number; phone?: string },
): PlatformEventEnvelope {
  return asEnv(
    buildObservationEnvelope({
      producer: i.service,
      sourceRef: { service: i.service, record_id: i.recordId },
      recordVersion: i.version ?? 1,
      status: i.status ?? "active",
      fingerprints: fingerprinter.fingerprints({ phones: [i.phone ?? "9876512345"], name: "Read Side Test", age: 33 }),
      keyId: "test-k1",
      ...(i.firId !== undefined ? { contextRefs: [{ service: "case-fir", record_id: `fir:${i.firId}` }] } : {}),
      scope: { tenant: "ap-police", nodes: i.nodes },
      correlationId: corr(),
      actor: svc(i.service),
    }),
  );
}

export function resolvedEvent(
  id: string,
  version: number,
  refs: Array<{ service: string; record_id: string }>,
  i: { merged?: string[]; nodes?: string[] } = {},
): PlatformEventEnvelope {
  return asEnv(
    buildEnvelope({
      topic: "entity.resolved.v1",
      producer: "entity-registry",
      eventKey: `${id}:${version}`,
      data: {
        entity_id: id,
        entity_version: version,
        entity_type: "person",
        resolution_method: i.merged ? "manual" : "deterministic",
        confidence: i.merged ? 0.9 : 1,
        source_refs: refs,
        ...(i.merged ? { merged_entity_ids: i.merged } : {}),
      },
      actor: svc("entity-registry"),
      scope: { tenant: "ap-police", nodes: i.nodes ?? ["ap"] },
      correlationId: corr(),
    }),
  );
}

export function linkedEvent(linkId: string, version: number, from: string, to: string, status: "active" | "retracted"): PlatformEventEnvelope {
  return asEnv(
    buildEnvelope({
      topic: "entity.linked.v1",
      producer: "entity-registry",
      eventKey: `${linkId}:${version}`,
      data: {
        link_id: linkId,
        link_version: version,
        from_entity_id: from,
        to_entity_id: to,
        link_type: "same_as_candidate",
        status,
        confidence: 0.9,
        basis_refs: [{ service: "case-fir", record_id: "person:1" }],
      },
      actor: svc("entity-registry"),
      scope: { tenant: "ap-police", nodes: ["ap"] },
      correlationId: corr(),
    }),
  );
}

/** The five consumers on the test database with an in-memory DLQ; publish(env) routes by the envelope's topic. */
export function testConsumers(pool: pg.Pool) {
  const dlq = memoryTransport();
  const consumers = createReadSideConsumers({ pool, dlq, stations: STATIONS, logger: { warn: () => undefined, error: () => undefined }, maxAttempts: 1 });
  return {
    consumers,
    dlq,
    publish: (env: PlatformEventEnvelope) => consumers.get(env.schema)!.handleMessage(Buffer.from(JSON.stringify(env))),
  };
}

export async function testApp(pool: pg.Pool) {
  await ensureTestPlatformKey();
  return buildReadSideApp({
    pool,
    internalAudience: "https://read-side.test.invalid",
    sweep: async () => null,
    pushConsumers: null,
    readiness: { consumerRunning: null, relayReady: null },
    verifyToken: async () => {
      throw new Error("no OIDC in tests");
    },
    logger: false,
  });
}

export function token(nodes: string[] = ["ap"], user = "officer.reader", roles: string[] = ["viewer"], audience = "read-models"): Promise<string> {
  return mintTestAccessToken({ audience, sub: `user-${user}`, username: user, roles, tenant: "ap-police", nodes });
}

export async function outbox(pool: pg.Pool, topic: string): Promise<PlatformEventEnvelope[]> {
  const r = await pool.query<{ envelope: PlatformEventEnvelope }>(`SELECT envelope FROM read_side.event_outbox WHERE topic = $1 ORDER BY id`, [topic]);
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

let firSeq = 800000 + Math.floor(Math.random() * 90000) * 10;
/** A fresh FIR id per test. */
export const nextFirId = () => ++firSeq;
