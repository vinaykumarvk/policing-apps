import type { Actor, AuditWriter, EntityRef, TransactionHandle } from "@puda/workflow-engine";
import type { PoolClient } from "pg";
import { v4 as uuidv4 } from "uuid";

function getClient(txn: TransactionHandle): PoolClient {
  return txn.client as PoolClient;
}

export class ForensicAuditWriter implements AuditWriter {
  async writeTransitionEvent(
    entityRef: EntityRef, fromStateId: string, toStateId: string,
    transitionId: string, actor: Actor, remarks: string | undefined,
    txn: TransactionHandle
  ): Promise<void> {
    const client = getClient(txn);
    await client.query(
      `INSERT INTO audit_event (audit_event_id, entity_type, entity_id, event_type, from_state, to_state, transition_id, actor_type, actor_id, remarks, created_at)
       VALUES ($1, $2, $3, 'STATE_CHANGED', $4, $5, $6, $7, $8, $9, NOW())`,
      [uuidv4(), entityRef.entityType, entityRef.entityId, fromStateId, toStateId, transitionId, actor.actorType, actor.actorId, remarks || null]
    );
  }
}

/** Audit action for a report publish authorised by the platform step-up claim (ADR-006 D-P1-5). */
export const STEPUP_AUDIT_USE = "forensic.stepup:use";

/**
 * Appends one hash-chained audit_event row for a step-up use (entity = the platform session `sid` whose token carried
 * stepup_at). `detail` carries ids and times only (action, report id, stepup_at) — never a token or code. Pass the
 * caller's client to write inside its transaction.
 */
export async function writeStepUpAudit(
  run: { query: (sql: string, params: unknown[]) => Promise<unknown> },
  entry: { action: typeof STEPUP_AUDIT_USE; platformSessionId: string; actorUserId: string; detail: Record<string, unknown> },
): Promise<void> {
  await run.query(
    `INSERT INTO audit_event (audit_event_id, entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, created_at)
     VALUES ($1, 'platform_session', $2, $3, 'OFFICER', $4, $5, NOW())`,
    [uuidv4(), entry.platformSessionId, entry.action, entry.actorUserId, JSON.stringify({ outcome: "ALLOWED", ...entry.detail })],
  );
}
