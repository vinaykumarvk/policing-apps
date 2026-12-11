// entity-registry events (ADR-006 D-P5-3, D-P4-1, D-P4-4). Every event is built on the platform envelope
// (platform.event-envelope.v1, validated by the catalogue in buildEnvelope) and written to entity_registry.event_outbox on
// the caller's transaction client, so the state change and its event commit or roll back together:
//   - entity.resolved.v1  event_key <entity_id>:<entity_version>   (ordering key data.entity_id)
//   - entity.linked.v1    event_key <link_id>:<link_version>       (ordering key data.link_id; link_id = candidate_id)
//   - audit.event.v1      one per entity_registry.audit_event row; actor = the officer who decided.
// Payloads carry ids, versions, scores and source refs only — never a fingerprint or a raw identifier (G-P5-008).
import { AUDIT_EVENT_TOPICS, buildAuditEnvelope, buildEnvelope, enqueueEvent, type Queryable } from "@puda/api-core";

export const REGISTRY_SERVICE = "entity-registry";
export const REGISTRY_SCHEMA = "entity_registry";
export const OBSERVED_TOPIC = "entity.observed.v1";
export const RESOLVED_TOPIC = "entity.resolved.v1";
export const LINKED_TOPIC = "entity.linked.v1";
export const AUDIT_TOPIC = "audit.event.v1";
export const ENVELOPE_CONTRACT = "platform.event-envelope.v1";
/** Topics the relay publishes to (and their DLQs): created before the relay starts (auto-create is off). */
export const PRODUCED_TOPICS: readonly string[] = [RESOLVED_TOPIC, `${RESOLVED_TOPIC}.dlq`, LINKED_TOPIC, `${LINKED_TOPIC}.dlq`, ...AUDIT_EVENT_TOPICS];
export const TENANT = "ap-police";

export interface SourceRef {
  service: string;
  record_id: string;
}

/** Who caused a change: the service (an observation) or the officer (a decision), with the correlation id. */
export interface ActorContext {
  actor: { sub: string; kind: "user" | "service" };
  correlationId: string;
  /** officer token scope nodes (audit scope); service changes use the records' paths */
  scopeNodes?: string[];
}

export const SERVICE_ACTOR = { sub: REGISTRY_SERVICE, kind: "service" as const };

const NODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
/** Envelope scope nodes from record paths (valid, at most 64 characters, unique); none → ["ap"]. */
export function envelopeNodes(paths: readonly string[]): string[] {
  const out = [...new Set(paths.filter((p) => p.length <= 64 && NODE_RE.test(p)))].sort();
  return out.length > 0 ? out : ["ap"];
}

export interface ResolvedInput {
  entityId: string;
  version: number;
  entityType: string;
  method: "deterministic" | "manual";
  confidence: number;
  sourceRefs: SourceRef[];
  mergedEntityIds?: string[];
  paths: string[];
}

export async function emitResolved(client: Queryable, i: ResolvedInput, ctx: ActorContext): Promise<void> {
  const data: Record<string, unknown> = {
    entity_id: i.entityId,
    entity_version: i.version,
    entity_type: i.entityType,
    resolution_method: i.method,
    confidence: i.confidence,
    source_refs: i.sourceRefs,
  };
  if (i.mergedEntityIds && i.mergedEntityIds.length > 0) data.merged_entity_ids = i.mergedEntityIds;
  const env = buildEnvelope({
    topic: RESOLVED_TOPIC,
    producer: REGISTRY_SERVICE,
    eventKey: `${i.entityId}:${i.version}`,
    data,
    actor: ctx.actor,
    scope: { tenant: TENANT, nodes: envelopeNodes(i.paths) },
    correlationId: ctx.correlationId,
  });
  await enqueueEvent(client, env, { schema: REGISTRY_SCHEMA });
}

export interface LinkedInput {
  linkId: string;
  linkVersion: number;
  from: string;
  to: string;
  status: "active" | "retracted";
  confidence: number;
  basisRefs: SourceRef[];
  paths: string[];
}

export async function emitLinked(client: Queryable, i: LinkedInput, ctx: ActorContext): Promise<void> {
  const env = buildEnvelope({
    topic: LINKED_TOPIC,
    producer: REGISTRY_SERVICE,
    eventKey: `${i.linkId}:${i.linkVersion}`,
    data: {
      link_id: i.linkId,
      link_version: i.linkVersion,
      from_entity_id: i.from,
      to_entity_id: i.to,
      link_type: "same_as_candidate",
      status: i.status,
      confidence: i.confidence,
      basis_refs: i.basisRefs,
    },
    actor: ctx.actor,
    scope: { tenant: TENANT, nodes: envelopeNodes(i.paths) },
    correlationId: ctx.correlationId,
  });
  await enqueueEvent(client, env, { schema: REGISTRY_SCHEMA });
}

export interface AuditInput {
  action: "entity.merge" | "entity.merge.revert" | "entity.candidate.reject";
  resourceType: "merge" | "candidate";
  resourceId: string;
  detail: Record<string, unknown>;
}

/**
 * One entity_registry.audit_event row and its audit.event.v1 on `client` (same transaction). The actor is the officer
 * (ctx.actor), never the service; detail holds ids only (the officer's reason stays in the merge / candidate row).
 */
export async function writeAudit(client: Queryable, a: AuditInput, ctx: ActorContext): Promise<string> {
  const r = await client.query<{ audit_id: string }>(
    `INSERT INTO entity_registry.audit_event (actor_user_id, action, resource, outcome, detail)
     VALUES ($1, $2, $3, 'ALLOWED', $4::jsonb) RETURNING audit_id`,
    [ctx.actor.sub, a.action, `${a.resourceType}:${a.resourceId}`, JSON.stringify(a.detail)],
  );
  const auditId = String(r.rows[0].audit_id);
  const env = buildAuditEnvelope(
    { producer: REGISTRY_SERVICE, defaultNodes: ["ap"] },
    {
      auditId,
      action: a.action,
      outcome: "success",
      resourceType: a.resourceType,
      resourceId: a.resourceId,
      actorSub: ctx.actor.sub,
      scopeNodes: ctx.scopeNodes ?? null,
      tenant: TENANT,
      correlationId: ctx.correlationId,
    },
  );
  if (env.schema !== AUDIT_TOPIC) throw new Error(`unexpected audit topic ${env.schema}`);
  await enqueueEvent(client, env, { schema: REGISTRY_SCHEMA });
  return auditId;
}
