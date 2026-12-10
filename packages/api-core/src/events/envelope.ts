// ADR-006 D-P4-1: platform envelope builder and validator. The schemas live in the catalogue; this module only
// assembles the envelope and turns a catalogue rejection into EventContractError (EVENT_CONTRACT_INVALID).
import { randomUUID } from "node:crypto";
import { catalogue, catalogueTopic, type PlatformEventEnvelope } from "./catalogue";

export const EVENT_CONTRACT_INVALID = "EVENT_CONTRACT_INVALID" as const;

export class EventContractError extends Error {
  readonly code = EVENT_CONTRACT_INVALID;
  readonly topic: string | undefined;
  readonly errors: string;
  constructor(topic: string | undefined, errors: string) {
    super(`event contract violation${topic ? ` on ${topic}` : ""}: ${errors}`);
    this.name = "EventContractError";
    this.topic = topic;
    this.errors = errors;
  }
}

export function isEventContractError(e: unknown): e is EventContractError {
  return e instanceof EventContractError || (e as { code?: unknown } | null)?.code === EVENT_CONTRACT_INVALID;
}

export interface BuildEnvelopeInput<D = Record<string, unknown>> {
  topic: string;
  producer: string;
  eventKey: string;
  data: D;
  actor: { sub: string; kind: "user" | "service" };
  scope: { tenant: string; nodes: string[] };
  correlationId: string;
  causationId?: string;
  dataClassification?: "synthetic" | "restricted";
  occurredAt?: Date | string;
}

/**
 * Validates `event` as published on `topic` with the catalogue validator (envelope schema, schema === topic, producer
 * bound to the topic, payload schema). Throws EventContractError on any violation; returns the event typed.
 */
export function validatePlatformEvent<D = Record<string, unknown>>(topic: string, event: unknown): PlatformEventEnvelope<D> {
  let r: { ok: true } | { ok: false; errors: string };
  try {
    r = catalogue().validatePlatformEvent(topic, event);
  } catch (e) {
    throw new EventContractError(topic, (e as Error)?.message ?? String(e));
  }
  if (!r.ok) throw new EventContractError(topic, r.errors);
  return event as PlatformEventEnvelope<D>;
}

/** A platform envelope with a fresh uuid event_id, validated against the catalogue before it is returned. */
export function buildEnvelope<D = Record<string, unknown>>(input: BuildEnvelopeInput<D>): PlatformEventEnvelope<D> {
  const occurred = input.occurredAt ?? new Date();
  const envelope: PlatformEventEnvelope<D> = {
    event_id: randomUUID(),
    event_key: input.eventKey,
    schema: input.topic,
    occurred_at: occurred instanceof Date ? occurred.toISOString() : occurred,
    producer: input.producer,
    correlation_id: input.correlationId,
    ...(input.causationId !== undefined ? { causation_id: input.causationId } : {}),
    actor: input.actor,
    scope: input.scope,
    ...(input.dataClassification !== undefined ? { data_classification: input.dataClassification } : {}),
    data: input.data,
  };
  return validatePlatformEvent<D>(input.topic, envelope);
}

/** The value at the topic's catalogue key path (e.g. data.fir_id) as a string: the message / ordering key. */
export function orderingKeyOf(topic: string, envelope: unknown): string {
  const t = catalogueTopic(topic);
  if (!t) throw new EventContractError(topic, `unknown platform topic ${topic}`);
  let v: unknown = envelope;
  for (const part of t.key.split(".")) v = v == null ? undefined : (v as Record<string, unknown>)[part];
  if (v === undefined || v === null || (typeof v === "object")) throw new EventContractError(topic, `no scalar value at key path ${t.key}`);
  return String(v);
}

/** Every topic's dead-letter topic is <topic>.dlq (D-P4-1, events.json dlq). */
export function dlqTopic(topic: string): string {
  return `${topic}.dlq`;
}

/** Transport headers / Pub/Sub attributes carried by every published envelope. */
export function envelopeHeaders(envelope: Pick<PlatformEventEnvelope, "schema" | "producer" | "event_id" | "correlation_id">): Record<string, string> {
  return {
    schema: String(envelope.schema),
    producer: String(envelope.producer),
    event_id: String(envelope.event_id),
    correlation_id: String(envelope.correlation_id),
  };
}
