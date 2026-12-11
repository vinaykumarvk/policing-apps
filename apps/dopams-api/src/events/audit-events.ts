// audit.event.v1 on the platform envelope (platform.event-envelope.v1; ADR-006 D-P4-4). Every dopams audit row
// (audit_event: the generic request audit logger, the workflow transition writer, the report PDF gate and the
// @puda/ai-signoff adapter) enqueues exactly one audit.event.v1 into public.event_outbox on the same client, in the same
// transaction; the local audit table and its ADR-005 hash chain are unchanged. data = {audit_id, action, outcome,
// resource:{type,id}} — ids only. The api-core relay (events/event-relay.ts) publishes.
import { buildAuditEnvelope, enqueueEvent, type AuditEventInput, type AuditEventSource, type Queryable } from "@puda/api-core";
import type { DomainAuditRow } from "@puda/ai-signoff";

export const AUDIT_TOPIC = "audit.event.v1";
/** dopams' tables (and its outbox) live in the public schema of the dopams database. */
export const DOPAMS_EVENT_SCHEMA = "public";
export const AUDIT_SOURCE: AuditEventSource = { producer: "dopams", defaultNodes: ["ap"] };

/** Enqueues audit.event.v1 for one audit row on `client` (the row's own transaction). */
export async function enqueueAuditEvent(client: Queryable, input: AuditEventInput): Promise<boolean> {
  return enqueueEvent(client, buildAuditEnvelope(AUDIT_SOURCE, input), { schema: DOPAMS_EVENT_SCHEMA });
}

const OUTCOME: Record<DomainAuditRow["outcome"], AuditEventInput["outcome"]> = { ALLOWED: "success", DENIED: "denied", ERROR: "error" };

/** An @puda/ai-signoff audit row as the event input. */
export function signoffAuditInput(row: DomainAuditRow): AuditEventInput {
  return {
    auditId: row.auditId,
    action: row.action,
    outcome: OUTCOME[row.outcome] ?? "error",
    resourceType: row.entityType,
    resourceId: row.entityId,
    actorSub: row.actor,
    scopeNodes: row.scopePaths,
    correlationId: row.requestId,
  };
}
