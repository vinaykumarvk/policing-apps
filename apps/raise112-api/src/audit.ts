// Audit trail (raise112.audit_event). The database builds the hash chain; the application can only append.
import type { Pool, PoolClient } from "pg";

export interface AuditEntry {
  actorId: string;
  roles: readonly string[];
  action: string;
  entityType: string;
  entityId?: string | null;
  outcome: "ALLOWED" | "DENIED";
  purpose?: string | null;
  /** ids, counts and field names only: never names, numbers or call text */
  detail?: Record<string, unknown>;
}

export async function writeAudit(db: Pool | PoolClient, e: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO raise112.audit_event (actor_id, actor_roles, action, entity_type, entity_id, outcome, purpose, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [e.actorId, [...e.roles], e.action, e.entityType, e.entityId ?? null, e.outcome, e.purpose ?? null, JSON.stringify(e.detail ?? {})],
  );
}

export interface AuditCheck {
  events: number;
  headHash: string | null;
  firstBad: number | null;
}

export async function verifyAudit(db: Pool): Promise<AuditCheck> {
  const r = (await db.query("SELECT events, head_hash, first_bad FROM raise112.audit_verify()")).rows[0];
  return { events: Number(r.events), headHash: r.head_hash, firstBad: r.first_bad === null ? null : Number(r.first_bad) };
}
