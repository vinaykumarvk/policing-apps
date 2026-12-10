// cctns.fir.v1 on the platform envelope (ADR-006 D-P4-2; catalogue 1.3.0 schemas/topics/cctns.fir.v1.json): one thin
// change notification per committed FIR version, event_key <fir_id>:<record_version>, actor {sub: case-fir, kind:
// service}, scope from the change's police station. Stored by the cursor poller through the outbox sink below — the
// enqueue runs on the poll transaction's client, so the events and the cursor advance commit together.
import { randomBytes } from "node:crypto";
import { buildEnvelope, enqueueEvent, type PlatformEventEnvelope } from "@puda/api-core";
import type { CctnsChange, ConnectorMode, CursorPollerSink } from "@puda/api-integrations";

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

/** The poller's sink: case_fir.event_outbox through the api-core outbox (UNIQUE (topic, event_key) de-duplicates). */
export function outboxSink(): CursorPollerSink<PlatformEventEnvelope<FirChangeData>> {
  return {
    prepare: (change, mode) => firEnvelope(change, mode),
    async enqueue(client, items) {
      let inserted = 0;
      for (const envelope of items) if (await enqueueEvent(client, envelope, { schema: CASE_FIR_SCHEMA })) inserted++;
      return inserted;
    },
  };
}
