// read-side events (ADR-006 D-P5-4, D-P4-1, D-P4-4). Consumed topics (consumer id read-models, idempotent per topic by
// event_key in read_side.event_consumed): cctns.fir.v1, forensic.finding.v1, entity.observed.v1, entity.resolved.v1,
// entity.linked.v1. Produced: audit.event.v1 only — one per Case360 read (producer read-models) and per search query
// (producer search), built on the platform envelope (platform.event-envelope.v1, validated by the catalogue in
// buildAuditEnvelope) and written to read_side.event_outbox; the api-core relay publishes it. The actor is the reading
// officer (the token subject), never the service. The audit data carries ids only — never the search text.
import { randomUUID } from "node:crypto";
import { AUDIT_EVENT_TOPICS, buildAuditEnvelope, enqueueEvent, type Queryable } from "@puda/api-core";

/** Token audience of apps/read-side-api (it hosts read-models and search under it). */
export const READ_MODELS_SERVICE = "read-models";
export const SEARCH_SERVICE = "search";
export const READSIDE_SCHEMA = "read_side";
export const CONSUMER_ID = READ_MODELS_SERVICE;

export const FIR_TOPIC = "cctns.fir.v1";
export const FINDING_TOPIC = "forensic.finding.v1";
export const OBSERVED_TOPIC = "entity.observed.v1";
export const RESOLVED_TOPIC = "entity.resolved.v1";
export const LINKED_TOPIC = "entity.linked.v1";
export const AUDIT_TOPIC = "audit.event.v1";
export const ENVELOPE_CONTRACT = "platform.event-envelope.v1";

/** The five consumed topics (the consumer subscribes to these; DLQs are created alongside). */
export const CONSUMED_TOPICS: readonly string[] = [FIR_TOPIC, FINDING_TOPIC, OBSERVED_TOPIC, RESOLVED_TOPIC, LINKED_TOPIC];
export const CONSUMED_TOPICS_WITH_DLQ: readonly string[] = CONSUMED_TOPICS.flatMap((t) => [t, `${t}.dlq`]);
/** Topics the relay publishes to (and their DLQs): created before the relay starts (auto-create is off). */
export const PRODUCED_TOPICS: readonly string[] = [...AUDIT_EVENT_TOPICS];
export const TENANT = "ap-police";

export interface ReadAudit {
  producer: typeof READ_MODELS_SERVICE | typeof SEARCH_SERVICE;
  action: "case360.read" | "search.query";
  outcome: "success" | "denied" | "error";
  resourceType: "case360" | "search";
  resourceId: string;
  reasonCode?: string;
  actorSub: string;
  scopeNodes: readonly string[];
  correlationId: string;
}

/** One audit.event.v1 for a read, on `client` (its own statement; the read itself changes nothing). */
export async function writeReadAudit(client: Queryable, a: ReadAudit): Promise<string> {
  const auditId = randomUUID();
  const env = buildAuditEnvelope(
    { producer: a.producer, tenant: TENANT, defaultNodes: ["ap"] },
    {
      auditId,
      action: a.action,
      outcome: a.outcome,
      resourceType: a.resourceType,
      resourceId: a.resourceId,
      reasonCode: a.reasonCode ?? null,
      actorSub: a.actorSub,
      scopeNodes: a.scopeNodes,
      tenant: TENANT,
      correlationId: a.correlationId,
    },
  );
  if (env.schema !== AUDIT_TOPIC) throw new Error(`unexpected audit topic ${env.schema}`);
  await enqueueEvent(client, env, { schema: READSIDE_SCHEMA });
  return auditId;
}
