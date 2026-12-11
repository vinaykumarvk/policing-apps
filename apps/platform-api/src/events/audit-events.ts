// ADR-006 D-P4-4: platform-api (catalogue service identity-postings) emits audit.event.v1 on the platform envelope
// (platform.event-envelope.v1) for every row of its central audit ledger, platform.authorization_decision_evidence,
// in the same transaction as that row (platform.event_outbox, migration 009). data carries ids and classification
// only: audit_id (decision_id → uuid), action, outcome, resource {type,id}, reason_code; actor = the claims subject,
// else the service; scope = the service default; correlation_id = the decision's correlation id when it fits.
import { buildAuditEnvelope, enqueueEvent, type AuditEventInput, type AuditEventSource, type Queryable } from "@puda/api-core";
import type { AuthorizationDecisionEvidence } from "../../../../packages/audit-ledger/src";

export const AUDIT_TOPIC = "audit.event.v1";
export const PLATFORM_EVENT_SCHEMA = "platform";
export const AUDIT_SOURCE: AuditEventSource = { producer: "identity-postings", defaultNodes: ["ap"] };

/** Enqueues audit.event.v1 for one audit row on `client` (the row's own transaction). */
export async function enqueueAuditEvent(client: Queryable, input: AuditEventInput): Promise<boolean> {
  return enqueueEvent(client, buildAuditEnvelope(AUDIT_SOURCE, input), { schema: PLATFORM_EVENT_SCHEMA });
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

/** The acting subject recorded in a decision's claims snapshot (subject_id, subject, or subject.user_id). */
export function claimsSubject(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const s = snapshot as Record<string, unknown>;
  const subject = s.subject;
  return (
    str(s.subject_id) ??
    str(subject) ??
    (subject && typeof subject === "object" ? str((subject as Record<string, unknown>).user_id) ?? str((subject as Record<string, unknown>).subject_id) : null)
  );
}

/** The audit.event.v1 input for one decision-evidence row (ids only: no detail, no claims beyond the subject id). */
export function evidenceAuditInput(evidence: Readonly<AuthorizationDecisionEvidence>): AuditEventInput {
  return {
    auditId: evidence.decision_id,
    action: evidence.action,
    outcome: evidence.outcome === "allow" ? "success" : "denied",
    resourceType: evidence.resource?.kind ?? "unknown",
    resourceId: evidence.resource?.resource_id ?? null,
    reasonCode: evidence.reason,
    actorSub: claimsSubject(evidence.claims_snapshot),
    correlationId: evidence.correlation_id,
  };
}
