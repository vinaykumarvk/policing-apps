import type { Actor, AuditWriter, EntityRef, TransactionHandle } from "@puda/workflow-engine";
import type { PoolClient } from "pg";
import { v4 as uuidv4 } from "uuid";
import { insertAuditRow } from "../events/audit-events";

function getClient(txn: TransactionHandle): PoolClient {
  return txn.client as PoolClient;
}

export class SmAuditWriter implements AuditWriter {
  async writeTransitionEvent(
    entityRef: EntityRef, fromStateId: string, toStateId: string,
    transitionId: string, actor: Actor, remarks: string | undefined,
    txn: TransactionHandle
  ): Promise<void> {
    const client = getClient(txn);
    // ADR-006 D-P4-4: the row and its audit.event.v1 commit with the transition's transaction
    await insertAuditRow(
      client,
      `INSERT INTO audit_log (audit_id, entity_type, entity_id, event_type, from_state, to_state, transition_id, actor_type, actor_id, remarks, created_at)
       VALUES ($1, $2, $3, 'STATE_CHANGED', $4, $5, $6, $7, $8, $9, NOW()) RETURNING audit_id`,
      [uuidv4(), entityRef.entityType, entityRef.entityId, fromStateId, toStateId, transitionId, actor.actorType, actor.actorId, remarks || null],
      { entityType: entityRef.entityType, entityId: entityRef.entityId, eventType: "STATE_CHANGED", actorSub: actor.actorType === "SYSTEM" ? null : actor.actorId },
    );
  }
}
