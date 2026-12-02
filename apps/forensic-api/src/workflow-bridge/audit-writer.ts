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

/** Audit actions for the report-publish step-up (FR-015 WP-5), named like the audit catalogue (`<domain>.<entity>:<verb>`). */
export const STEPUP_AUDIT_CREATE = "forensic.stepup:create";
export const STEPUP_AUDIT_CONSUME = "forensic.stepup:consume";

/**
 * Appends one hash-chained audit_event row for a step-up event (entity = the stepup_session row). `detail` carries ids
 * only (action, jti, report id) — never a token or code. Pass `client` to write inside the caller's transaction.
 */
export async function writeStepUpAudit(
  run: { query: (sql: string, params: unknown[]) => Promise<unknown> },
  entry: { action: typeof STEPUP_AUDIT_CREATE | typeof STEPUP_AUDIT_CONSUME; stepupSessionId: string; actorUserId: string; detail: Record<string, unknown> },
): Promise<void> {
  await run.query(
    `INSERT INTO audit_event (audit_event_id, entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, created_at)
     VALUES ($1, 'stepup_session', $2, $3, 'OFFICER', $4, $5, NOW())`,
    [uuidv4(), entry.stepupSessionId, entry.action, entry.actorUserId, JSON.stringify({ outcome: "ALLOWED", ...entry.detail })],
  );
}
