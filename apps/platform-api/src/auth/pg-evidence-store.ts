// Postgres-backed authorization-decision-evidence ledger (G-SEC-002).
// Persists every platform allow/deny decision into
// platform.authorization_decision_evidence (schema: migration 001).
// ADR-006 D-P4-4: each row also enqueues audit.event.v1 in platform.event_outbox in the same transaction.
import { Pool } from "pg";
import { inAuditTransaction, type Queryable } from "@puda/api-core";
import type { AuthorizationDecisionEvidence } from "../../../../packages/audit-ledger/src";
import { enqueueAuditEvent, evidenceAuditInput } from "../events/audit-events";

export interface EvidenceStore {
  append: (evidence: Readonly<AuthorizationDecisionEvidence>) => Promise<void>;
  listRecent: (limit: number) => Promise<readonly StoredDecisionEvidence[]>;
}

export interface StoredDecisionEvidence {
  decision_id: string;
  occurred_at: string;
  correlation_id: string;
  outcome: string;
  reason: string;
  policy_version: string;
  path: string;
  action: string;
  claims_snapshot: object;
  resource?: object;
}

function parseDetail(detail: string): unknown {
  try {
    return JSON.parse(detail);
  } catch {
    return detail;
  }
}

/**
 * Writes one evidence row on `client` and — only when the row is new (not an ON CONFLICT replay) — its audit.event.v1
 * outbox row on the same client (ADR-006 D-P4-4). The caller owns the transaction. Returns true when a row was written.
 */
export async function appendEvidenceOn(client: Queryable, evidence: Readonly<AuthorizationDecisionEvidence>): Promise<boolean> {
  const r = await client.query(
    `INSERT INTO platform.authorization_decision_evidence
             (decision_id, evidence_schema_version, occurred_at, correlation_id,
              outcome, reason, policy_version, entitlement_policy_version,
              path, action, claims_snapshot, resource, redaction_decision,
              decision_inputs, retrieval, integrity)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
           ON CONFLICT (decision_id) DO NOTHING`,
          [
            evidence.decision_id,
            evidence.evidence_schema_version,
            evidence.occurred_at,
            evidence.correlation_id,
            evidence.outcome,
            evidence.reason,
            evidence.policy_version,
            evidence.entitlement_policy_version,
            evidence.path,
            evidence.action,
            JSON.stringify(evidence.claims_snapshot),
            // The ledger table has no detail column: an admin action's detail (e.g. posting user, node, dates, additional
            // charge — LLD FR-008 §14, AT-FR008-15) is kept inside the resource JSON so it is persisted and readable.
            JSON.stringify(evidence.detail ? { ...evidence.resource, detail: parseDetail(evidence.detail) } : evidence.resource),
            JSON.stringify(evidence.redaction_decision),
            JSON.stringify(evidence.decision_inputs),
            evidence.retrieval ? JSON.stringify(evidence.retrieval) : null,
            JSON.stringify(evidence.integrity),
          ],
  );
  if ((r.rowCount ?? 0) !== 1) return false;
  await enqueueAuditEvent(client, evidenceAuditInput(evidence));
  return true;
}

export interface EvidenceStoreOptions {
  /** called after a commit that enqueued an audit.event.v1 (kicks the outbox relay) */
  afterCommit?: () => void;
}

export function createPgEvidenceStore(pool: Pool, opts: EvidenceStoreOptions = {}): EvidenceStore {
  return {
    append: async (evidence) => {
      try {
        // ADR-006 D-P4-4: the ledger row and its audit.event.v1 commit (or roll back) together.
        const written = await inAuditTransaction(pool, (client) => appendEvidenceOn(client, evidence));
        if (written) opts.afterCommit?.();
      } catch (error) {
        // The ledger must never take the request path down, but a write
        // failure is an operational incident â log it loudly for alerting.
        console.error(
          JSON.stringify({
            alert: "decision-evidence-write-failed",
            decision_id: evidence.decision_id,
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    },
    listRecent: async (limit) => {
      const result = await pool.query<StoredDecisionEvidence>(
        `SELECT decision_id, occurred_at, correlation_id, outcome, reason,
                policy_version, path, action, claims_snapshot, resource
           FROM platform.authorization_decision_evidence
          ORDER BY occurred_at DESC
          LIMIT $1`,
        [Math.min(Math.max(limit, 1), 100)],
      );
      return result.rows;
    },
  };
}
