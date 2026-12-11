// social-media audit.event.v1 (ADR-006 D-P4-4) on the platform envelope (platform.event-envelope.v1). Every audit_log
// row the service writes enqueues one audit.event.v1 in public.event_outbox on the SAME client / transaction as the
// row (event_key = data.audit_id = the row's audit_id); the api-core relay (events/event-relay.ts) publishes. data
// carries ids and classification only; actor = the request principal or the service; scope = the principal's
// jurisdiction nodes, else "ap"; correlation_id = the request id.
import {
  auditPrincipal,
  buildAuditEnvelope,
  enqueueEvent,
  inAuditTransaction,
  type AuditDb,
  type AuditEventInput,
  type AuditEventSource,
  type AuditPrincipalLike,
  type Queryable,
} from "@puda/api-core";
import type { DomainAuditRow } from "@puda/ai-signoff";
import type { Pool, PoolClient } from "pg";
import { kickOutboxRelay } from "./event-relay";

export const AUDIT_TOPIC = "audit.event.v1";
/** social-media's tables (and its outbox) live in the public schema of the social_media database. */
export const SM_EVENT_SCHEMA = "public";
export const AUDIT_SOURCE: AuditEventSource = { producer: "social-media", defaultNodes: ["ap"] };

/** Enqueues audit.event.v1 for one audit_log row on `client` (the row's own transaction). */
export async function enqueueAuditEvent(client: Queryable, input: AuditEventInput): Promise<boolean> {
  return enqueueEvent(client, buildAuditEnvelope(AUDIT_SOURCE, input), { schema: SM_EVENT_SCHEMA });
}

const OUTCOMES = { ALLOWED: "success", DENIED: "denied", ERROR: "error" } as const;

/** ai-signoff adapter row → audit event input. */
export function signoffAuditInput(row: DomainAuditRow): AuditEventInput {
  return {
    auditId: row.auditId,
    action: row.action,
    outcome: OUTCOMES[row.outcome] ?? "error",
    resourceType: row.entityType,
    resourceId: row.entityId,
    actorSub: row.actor,
    scopeNodes: row.scopePaths,
    correlationId: row.requestId,
  };
}

/** Fields of a direct audit_log insert the event is built from (the row id comes from RETURNING audit_id). */
export interface DirectAuditFields {
  entityType: string;
  entityId?: string | null;
  eventType: string;
  outcome?: AuditEventInput["outcome"];
  actorSub?: string | null;
  scopeNodes?: readonly string[] | null;
  correlationId?: string | null;
  /** the request principal (request.authUser): actor, scope and tenant; overrides actorSub / scopeNodes */
  principal?: AuditPrincipalLike | null;
}

/**
 * Runs an `INSERT INTO audit_log … RETURNING audit_id` and enqueues its audit.event.v1 so both commit together (a pool
 * → own transaction; a client in a transaction → savepoint inside it; a bare client → own transaction). Returns the
 * insert's result.
 */
export async function insertAuditRow(
  dbIn: Queryable | Pool | PoolClient,
  sql: string,
  params: unknown[],
  fields: DirectAuditFields,
): Promise<{ rows: any[]; rowCount: number | null }> {
  // a PoolClient's own connect() is not a pool's; inAuditTransaction tells them apart by release()
  const db = dbIn as AuditDb;
  const ownTx = typeof db.release !== "function" && typeof db.connect === "function";
  const result = await inAuditTransaction(db, async (client) => {
    const r = await client.query(sql, params);
    for (const row of r.rows as Array<{ audit_id: string }>) {
      await enqueueAuditEvent(client, {
        auditId: String(row.audit_id),
        action: fields.eventType,
        outcome: fields.outcome ?? "success",
        resourceType: fields.entityType,
        resourceId: fields.entityId ?? null,
        actorSub: fields.actorSub ?? null,
        scopeNodes: fields.scopeNodes ?? null,
        ...(fields.principal ? auditPrincipal(fields.principal) : {}),
        correlationId: fields.correlationId ?? null,
      });
    }
    return r as { rows: any[]; rowCount: number | null };
  });
  // kick after a commit this helper owns; inside a caller's transaction the interval / the caller's kick publishes
  if (ownTx) kickOutboxRelay();
  return result;
}
