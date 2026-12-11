// kavach audit.event.v1 (ADR-006 D-P4-4): every kavach.audit_event row is mirrored by one audit.event.v1 on the
// platform envelope (platform.event-envelope.v1), written to kavach.event_outbox in the SAME transaction as the row
// (api-core buildAuditEnvelope + enqueueEvent); the outbox relay (events/outbox-relay.ts) publishes it. data carries
// ids and classification only — never the row's detail. kavach.audit_event ids are bigserial: the event's audit_id is
// api-core auditEventId("kavach", audit_id) (stable uuid v5). The local table and its append-only triggers are unchanged.
import {
  auditAction,
  buildAuditEnvelope,
  enqueueEvent,
  type AuditEventInput,
  type AuditEventOutcome,
  type AuditEventSource,
  type Queryable,
} from "@puda/api-core";

export const AUDIT_TOPIC = "audit.event.v1";
/** kavach's outbox lives in the kavach schema of the kavach database. */
export const KAVACH_EVENT_SCHEMA = "kavach";
export const AUDIT_SOURCE: AuditEventSource = { producer: "kavach", defaultNodes: ["ap"] };

/** Enqueues audit.event.v1 for one audit row on `client` (the row's own transaction). */
export async function enqueueAuditEvent(client: Queryable, input: AuditEventInput): Promise<boolean> {
  return enqueueEvent(client, buildAuditEnvelope(AUDIT_SOURCE, input), { schema: KAVACH_EVENT_SCHEMA });
}

/** The columns of a kavach.audit_event row the event is built from. */
export interface KavachAuditRow {
  auditId: string | number;
  actorUserId: string;
  action: string;
  resource: string;
  scopePaths: readonly string[];
  outcome: "ALLOWED" | "DENIED" | "ERROR";
  requestId?: string | null;
}

const OUTCOMES: Record<KavachAuditRow["outcome"], AuditEventOutcome> = { ALLOWED: "success", DENIED: "denied", ERROR: "error" };

/** Non-person actors of kavach audit rows (jobs, CLIs, unauthenticated callers): the service is the event's actor. */
export function isServiceActor(actor: string): boolean {
  return !actor || actor === "anonymous" || actor === "system" || /^(system|cli)[:_-]/.test(actor);
}

/**
 * resource → {type, id}: "alert:<id>" / "analytics:risk_score:ap" → type before the first ":", id after it;
 * "<METHOD> /path" (the audit hook) → type "endpoint", id "<METHOD> /path"; anything else → type "kavach", id as is.
 * api-core normalises both into the catalogue patterns.
 */
export function auditResourceOf(resource: string): { resourceType: string; resourceId: string } {
  const m = /^([A-Za-z][A-Za-z0-9_]*):(.+)$/.exec(resource);
  if (m) return { resourceType: m[1], resourceId: m[2] };
  if (/^[A-Z]+ \//.test(resource)) return { resourceType: "endpoint", resourceId: resource };
  return { resourceType: "kavach", resourceId: resource };
}

/** The api-core input for one kavach.audit_event row. */
export function kavachAuditInput(row: KavachAuditRow): AuditEventInput {
  const { resourceType, resourceId } = auditResourceOf(row.resource);
  return {
    auditId: row.auditId,
    action: auditAction(row.action, resourceType),
    outcome: OUTCOMES[row.outcome] ?? "error",
    resourceType,
    resourceId,
    actorSub: isServiceActor(row.actorUserId) ? null : row.actorUserId,
    scopeNodes: row.scopePaths,
    correlationId: row.requestId ?? null,
  };
}

/** Enqueues audit.event.v1 for a kavach.audit_event row inserted on `client` (RETURNING audit_id). */
export async function enqueueKavachAudit(client: Queryable, row: KavachAuditRow): Promise<boolean> {
  return enqueueAuditEvent(client, kavachAuditInput(row));
}
