// cctns.fir.v1 on the platform envelope (ADR-006 D-P4-2; catalogue 1.3.0 schemas/topics/cctns.fir.v1.json): one thin
// change notification per committed FIR version, event_key <fir_id>:<record_version>, actor {sub: case-fir, kind:
// service}, scope from the change's police station. Stored by the cursor poller through the outbox sink below — the
// enqueue runs on the poll transaction's client, so the events and the cursor advance commit together.
import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { buildEnvelope, enqueueEvent, type EntityObservedData, type PlatformEventEnvelope } from "@puda/api-core";
import type { CctnsChange, CctnsFirDetail, ConnectorMode, CursorPollerSink } from "@puda/api-integrations";
import { accusedObservations, type FirObservationSource } from "./entity-observations";

export const CASE_FIR_SCHEMA = "case_fir";
export const CASE_FIR_SERVICE = "case-fir";
export const FIR_TOPIC = "cctns.fir.v1";
export const FIR_TOPICS = [FIR_TOPIC, `${FIR_TOPIC}.dlq`];
/** Platform tenant of every case-fir event (one state police tenant). */
export const TENANT = "ap-police";

export interface FirChangeData {
  fir_id: number;
  record_version: number;
  change_seq: number;
  change_type: "INSERT" | "UPDATE";
  fir_reg_num: string | null;
  ps_cd: string;
  changed_at: string;
  source: { connector: "cctns"; mode: ConnectorMode };
}

/** Builds and validates (EventContractError on a feed defect) the envelope of one CCTNS change. */
export function firEnvelope(change: CctnsChange, mode: ConnectorMode): PlatformEventEnvelope<FirChangeData> {
  return buildEnvelope<FirChangeData>({
    topic: FIR_TOPIC,
    producer: CASE_FIR_SERVICE,
    eventKey: `${change.fir_id}:${change.record_version}`,
    data: {
      fir_id: change.fir_id,
      record_version: change.record_version,
      change_seq: change.change_seq,
      change_type: change.change_type,
      fir_reg_num: change.fir_reg_num ?? null,
      ps_cd: change.ps_cd,
      changed_at: change.changed_at,
      source: { connector: "cctns", mode },
    },
    actor: { sub: CASE_FIR_SERVICE, kind: "service" },
    scope: { tenant: TENANT, nodes: [`ps:${change.ps_cd}`] },
    correlationId: randomBytes(16).toString("hex"),
    ...(mode === "simulator" ? { dataClassification: "synthetic" as const } : {}),
    occurredAt: change.changed_at,
  });
}

/** One change's outbox rows: its cctns.fir.v1 and (D-P5-2, with a fingerprinter) the accused's entity.observed.v1. */
export interface FirOutboxItem {
  fir: PlatformEventEnvelope<FirChangeData>;
  observations: PlatformEventEnvelope<EntityObservedData>[];
}

export interface OutboxSinkOptions {
  /** D-P5-2: null/undefined → no detail fetch and no observations (behaviour as in Phase 4) */
  observations?: FirObservationSource | null;
  /** the runtime pool: skips the detail fetch of a change whose cctns.fir.v1 row is already committed (re-scan window) */
  pool?: Pick<Pool, "query">;
}

/**
 * The poller's sink: case_fir.event_outbox through the api-core outbox (UNIQUE (topic, event_key) de-duplicates, so the
 * re-scan window never stores an event twice). With observations, `fetch` reads the FIR detail before the transaction
 * (a failure fails the poll; the cursor stays) unless the change's cctns.fir.v1 is already committed — then its
 * observations were committed in that same transaction and nothing is fetched or enqueued again.
 */
export function outboxSink(o: OutboxSinkOptions = {}): CursorPollerSink<FirOutboxItem, CctnsFirDetail | null> {
  const obs = o.observations ?? null;
  const sink: CursorPollerSink<FirOutboxItem, CctnsFirDetail | null> = {
    prepare(change, mode, detail) {
      const fir = firEnvelope(change, mode);
      const observations =
        obs && detail
          ? accusedObservations(obs.fingerprinter, change, detail, mode, { correlationId: fir.correlation_id, causationId: fir.event_id }, CASE_FIR_SERVICE, TENANT)
          : [];
      return { fir, observations };
    },
    async enqueue(client, items) {
      let inserted = 0;
      for (const item of items) {
        if (await enqueueEvent(client, item.fir, { schema: CASE_FIR_SCHEMA })) inserted++;
        for (const envelope of item.observations) if (await enqueueEvent(client, envelope, { schema: CASE_FIR_SCHEMA })) inserted++;
      }
      return inserted;
    },
  };
  if (obs) {
    sink.fetch = async (change) => {
      if (change.change_type !== "INSERT" && change.change_type !== "UPDATE") return null;
      if (o.pool) {
        const done = await o.pool.query(`SELECT 1 FROM ${CASE_FIR_SCHEMA}.event_outbox WHERE topic = $1 AND event_key = $2`, [FIR_TOPIC, `${change.fir_id}:${change.record_version}`]);
        if ((done.rowCount ?? 0) > 0) return null;
      }
      return obs.getFir(change.fir_id);
    };
  }
  return sink;
}
