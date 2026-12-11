// case-fir audit trail (ADR-006 D-P4-4): every case_fir.audit_event row is written together with one audit.event.v1 on
// the platform envelope (platform.event-envelope.v1) in case_fir.event_outbox, on the caller's transaction client, so
// both commit or roll back together. The only audited action today is the operator cursor reset
// (scripts/reset-connector-cursor.ts, `connector.cursor.reset`). data = ids and classification only (audit_id — the
// bigserial row id mapped to a stable uuid v5 — action, outcome, resource {type, id}); never the detail column.
import { buildAuditEnvelope, enqueueEvent, type AuditEventOutcome, type Queryable } from "@puda/api-core";
import { CASE_FIR_SCHEMA, CASE_FIR_SERVICE } from "./fir-events";

export const AUDIT_TOPIC = "audit.event.v1";
/** Scope of a case-fir audit event when the actor carries none: the state node. */
export const AUDIT_DEFAULT_NODES = ["ap"] as const;

export type CaseFirAuditOutcome = "ALLOWED" | "DENIED" | "FAILED";

export interface CaseFirAuditRow {
  /** operator id (the --actor of a script) */
  actorUserId: string;
  action: string;
  /** "<type>:<id>", e.g. connector:cctns */
  resource: string;
  outcome: CaseFirAuditOutcome;
  detail?: Record<string, unknown>;
  correlationId?: string | null;
}

const OUTCOME: Record<CaseFirAuditOutcome, AuditEventOutcome> = { ALLOWED: "success", DENIED: "denied", FAILED: "error" };

/**
 * Inserts one case_fir.audit_event row and enqueues its audit.event.v1 on `client`. The caller owns the transaction
 * (BEGIN … COMMIT); a ROLLBACK removes both. Returns the row's audit_id.
 */
export async function writeAuditEvent(client: Queryable, row: CaseFirAuditRow): Promise<string> {
  const r = await client.query<{ audit_id: string }>(
    `INSERT INTO case_fir.audit_event (actor_user_id, action, resource, outcome, detail)
     VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING audit_id`,
    [row.actorUserId, row.action, row.resource, row.outcome, JSON.stringify(row.detail ?? {})],
  );
  const auditId = String(r.rows[0].audit_id);
  const sep = row.resource.indexOf(":");
  const envelope = buildAuditEnvelope(
    { producer: CASE_FIR_SERVICE, defaultNodes: AUDIT_DEFAULT_NODES },
    {
      auditId,
      action: row.action,
      outcome: OUTCOME[row.outcome],
      resourceType: sep > 0 ? row.resource.slice(0, sep) : row.resource,
      resourceId: sep > 0 ? row.resource.slice(sep + 1) : null,
      actorSub: row.actorUserId,
      correlationId: row.correlationId ?? null,
    },
  );
  if (envelope.schema !== AUDIT_TOPIC) throw new Error(`unexpected audit topic ${envelope.schema}`);
  await enqueueEvent(client, envelope, { schema: CASE_FIR_SCHEMA });
  return auditId;
}
