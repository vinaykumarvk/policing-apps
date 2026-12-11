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

const FINGERPRINT_KEY_ORDER = ["phone", "national_id", "handle", "name_key", "age_band"] as const;

/**
 * The envelope with data.fingerprints in the D-P5-1 key order (phone, national_id, handle, name_key, age_band). The
 * outbox stores envelopes as jsonb, which reorders object keys; the relay applies this before publishing so the wire
 * form of entity.observed.v1 is the one the chassis built. Other keys and other topics are returned unchanged.
 */
export function withCanonicalFingerprints<T>(envelope: T): T {
  const env = envelope as { data?: { fingerprints?: Record<string, unknown> } } | null;
  const fp = env?.data?.fingerprints;
  if (!fp || typeof fp !== "object" || Array.isArray(fp)) return envelope;
  const ordered: Record<string, unknown> = {};
  for (const k of FINGERPRINT_KEY_ORDER) if (k in fp) ordered[k] = fp[k];
  for (const [k, v] of Object.entries(fp)) if (!(k in ordered)) ordered[k] = v;
  return { ...(envelope as object), data: { ...env!.data, fingerprints: ordered } } as T;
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
