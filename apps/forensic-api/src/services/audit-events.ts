// audit.event.v1 on the platform envelope (platform.event-envelope.v1; ADR-006 D-P4-4). Every forensic audit_event row
// — the generic request audit logger, the workflow transition / step-up writers and the ai-signoff adapter — enqueues
// exactly one audit.event.v1 in forensic's outbox (public.event_outbox) on the same client, so the audit row and the
// event commit or roll back together. data carries ids and classification only (audit_id, action, outcome,
// resource {type,id}); actor = the request principal or the service; scope = the principal's nodes, else ["ap"];
// correlation_id = the request id. The api-core relay (services/event-relay.ts) publishes.
import {
  buildAuditEnvelope,
  enqueueEvent,
  type AuditEventInput,
  type AuditEventSource,
  type Queryable,
} from "@puda/api-core";
import type { DomainAuditRow } from "@puda/ai-signoff";
import { FORENSIC_EVENT_SCHEMA, FORENSIC_SERVICE } from "./finding-events";

export const AUDIT_TOPIC = "audit.event.v1";
export const AUDIT_SOURCE: AuditEventSource = { producer: FORENSIC_SERVICE, defaultNodes: ["ap"] };

/** Enqueues audit.event.v1 for one audit_event row on `client` (the row's own transaction). */
export async function enqueueAuditEvent(client: Queryable, input: AuditEventInput): Promise<boolean> {
  return enqueueEvent(client, buildAuditEnvelope(AUDIT_SOURCE, input), { schema: FORENSIC_EVENT_SCHEMA });
}

const OUTCOME: Record<DomainAuditRow["outcome"], AuditEventInput["outcome"]> = { ALLOWED: "success", DENIED: "denied", ERROR: "error" };

/** ai-signoff audit row → audit.event.v1 input. */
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
