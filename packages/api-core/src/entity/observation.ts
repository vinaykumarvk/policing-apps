// ADR-006 D-P5-1: entity.observed.v1 envelope builder. Takes fingerprints only (never raw values) and validates the
// envelope with the catalogue through buildEnvelope, so any violation is an EventContractError.
import { buildEnvelope } from "../events/envelope";
import type { PlatformEventEnvelope } from "../events/catalogue";
import type { EntityFingerprints } from "./fingerprint";

export const ENTITY_OBSERVED_TOPIC = "entity.observed.v1" as const;

export interface SourceRef {
  service: string;
  record_id: string;
}

export interface EntityObservedData {
  source_key: string;
  source_ref: SourceRef;
  record_version: number;
  entity_type: "account" | "person" | "phone" | "vehicle";
  status: "active" | "withdrawn";
  fingerprints: EntityFingerprints;
  fingerprint_key_id: string;
  context_refs?: SourceRef[];
}

export interface ObservationEnvelopeInput {
  producer: string;
  sourceRef: SourceRef;
  recordVersion: number;
  entityType?: EntityObservedData["entity_type"];
  status: EntityObservedData["status"];
  fingerprints: EntityFingerprints;
  keyId: string;
  contextRefs?: SourceRef[];
  scope: { tenant: string; nodes: string[] };
  correlationId: string;
  actor: { sub: string; kind: "user" | "service" };
  causationId?: string;
  dataClassification?: "synthetic" | "restricted";
  occurredAt?: Date | string;
}

/** event_key "<service>:<record_id>:<recordVersion>", data.source_key "<service>:<record_id>". */
export function buildObservationEnvelope(input: ObservationEnvelopeInput): PlatformEventEnvelope<EntityObservedData> {
  const { service, record_id } = input.sourceRef;
  const sourceKey = `${service}:${record_id}`;
  const data: EntityObservedData = {
    source_key: sourceKey,
    source_ref: { service, record_id },
    record_version: input.recordVersion,
    entity_type: input.entityType ?? "person",
    status: input.status,
    fingerprints: input.fingerprints,
    fingerprint_key_id: input.keyId,
    ...(input.contextRefs !== undefined ? { context_refs: input.contextRefs.map((r) => ({ service: r.service, record_id: r.record_id })) } : {}),
  };
  return buildEnvelope<EntityObservedData>({
    topic: ENTITY_OBSERVED_TOPIC,
    producer: input.producer,
    eventKey: `${sourceKey}:${input.recordVersion}`,
    data,
    actor: input.actor,
    scope: input.scope,
    correlationId: input.correlationId,
    ...(input.causationId !== undefined ? { causationId: input.causationId } : {}),
    ...(input.dataClassification !== undefined ? { dataClassification: input.dataClassification } : {}),
    ...(input.occurredAt !== undefined ? { occurredAt: input.occurredAt } : {}),
  });
}
