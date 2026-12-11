import type { Actor, AuditWriter, EntityRef, TransactionHandle } from "@puda/workflow-engine";
import type { PoolClient } from "pg";
import { v4 as uuidv4 } from "uuid";
import { getLogContext } from "@puda/api-core";
import { enqueueAuditEvent } from "../services/audit-events";

function getClient(txn: TransactionHandle): PoolClient {
  return txn.client as PoolClient;
}

/** ADR-006 D-P4-4: the audit_event row and its audit.event.v1 are written on the same client (one transaction). */
export class ForensicAuditWriter implements AuditWriter {
  async writeTransitionEvent(
    entityRef: EntityRef, fromStateId: string, toStateId: string,
    transitionId: string, actor: Actor, remarks: string | undefined,
    txn: TransactionHandle
  ): Promise<void> {
    const client = getClient(txn);
    const r = await client.query(
      `INSERT INTO audit_event (audit_event_id, entity_type, entity_id, event_type, from_state, to_state, transition_id, actor_type, actor_id, remarks, created_at)
       VALUES ($1, $2, $3, 'STATE_CHANGED', $4, $5, $6, $7, $8, $9, NOW())
       RETURNING audit_event_id`,
      [uuidv4(), entityRef.entityType, entityRef.entityId, fromStateId, toStateId, transitionId, actor.actorType, actor.actorId, remarks || null]
    );
    await enqueueAuditEvent(client, {
      auditId: r.rows[0].audit_event_id,
      action: "STATE_CHANGED",
      outcome: "success",
      resourceType: entityRef.entityType,
      resourceId: entityRef.entityId,
      actorSub: actor.actorType === "SYSTEM" ? null : actor.actorId,
      correlationId: getLogContext()?.requestId ?? null,
    });
  }
}

/** Audit action for a report publish authorised by the platform step-up claim (ADR-006 D-P1-5). */
export const STEPUP_AUDIT_USE = "forensic.stepup:use";

/**
 * Appends one hash-chained audit_event row for a step-up use (entity = the platform session `sid` whose token carried
 * stepup_at). `detail` carries ids and times only (action, report id, stepup_at) — never a token or code. Pass the
 * caller's client to write inside its transaction; the row's audit.event.v1 is enqueued on the same client.
 */
export async function writeStepUpAudit(
  run: { query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> },
  entry: { action: typeof STEPUP_AUDIT_USE; platformSessionId: string; actorUserId: string; detail: Record<string, unknown> },
): Promise<void> {
  const r = await run.query(
    `INSERT INTO audit_event (audit_event_id, entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, created_at)
     VALUES ($1, 'platform_session', $2, $3, 'OFFICER', $4, $5, NOW())
     RETURNING audit_event_id`,
    [uuidv4(), entry.platformSessionId, entry.action, entry.actorUserId, JSON.stringify({ outcome: "ALLOWED", ...entry.detail })],
  );
  await enqueueAuditEvent(run as never, {
    auditId: r.rows[0].audit_event_id,
    action: entry.action,
    outcome: "success",
    resourceType: "platform_session",
    resourceId: entry.platformSessionId,
    actorSub: entry.actorUserId,
    correlationId: getLogContext()?.requestId ?? null,
  });
}
