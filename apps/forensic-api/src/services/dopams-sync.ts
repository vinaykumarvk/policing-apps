// FR-12 DOPAMS sync over the event backbone (ADR-006 D-P4-3). forensic makes no HTTP call to dopams: a sync
// re-enqueues the case's publishable findings as forensic.finding.v1 (idempotent via the outbox's UNIQUE (topic,
// event_key), event_key <finding_id>:<row_version>) and records a dopams_sync_event row whose status follows the
// outbox — QUEUED until every one of its events is published, then SENT. dopams consumes the topic
// (consumer dopams-forensic-finding). The retry routes re-enqueue and kick the relay.
import type { PoolClient } from "pg";
import { getClient, query } from "../db";
import { enqueueCaseFindings, FINDING_TOPIC } from "./finding-events";
import { kickOutboxRelay } from "./event-relay";

export const SYNC_QUEUED = "QUEUED";
export const SYNC_SENT = "SENT";

/** dopams_sync_event.payload_jsonb of an outbound sync: ids and event keys only (no titles, descriptions, entities). */
export interface SyncPayload {
  caseId: string;
  caseNumber: string | null;
  topic: typeof FINDING_TOPIC;
  findings: Array<{ findingId: string; eventKey: string }>;
  eventKeys: string[];
  syncedAt: string;
}

export class SyncCaseNotFoundError extends Error {
  constructor(caseId: string) {
    super(`Case ${caseId} not found`);
    this.name = "SyncCaseNotFoundError";
  }
}

async function inTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient();
  try {
    await client.query("BEGIN");
    const r = await fn(client);
    await client.query("COMMIT");
    return r;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** QUEUED while any of the keys is unpublished in the outbox, else SENT (nothing to publish counts as SENT). */
async function outboxStatus(client: Pick<PoolClient, "query">, eventKeys: string[]): Promise<string> {
  if (eventKeys.length === 0) return SYNC_SENT;
  const r = await client.query(
    `SELECT 1 FROM event_outbox WHERE topic = $1 AND event_key = ANY($2::text[]) AND published_at IS NULL LIMIT 1`,
    [FINDING_TOPIC, eventKeys],
  );
  return r.rows.length > 0 ? SYNC_QUEUED : SYNC_SENT;
}

/** Enqueues the case's publishable findings on `client` and returns the sync payload (throws when the case is unknown). */
async function enqueueCase(client: PoolClient, caseId: string, correlationId?: string | null): Promise<{ payload: SyncPayload; queued: number }> {
  const c = await client.query(`SELECT case_id, case_number FROM forensic_case WHERE case_id = $1`, [caseId]);
  if (c.rows.length === 0) throw new SyncCaseNotFoundError(caseId);
  const enqueued = await enqueueCaseFindings(client, caseId, correlationId);
  const payload: SyncPayload = {
    caseId,
    caseNumber: c.rows[0].case_number ?? null,
    topic: FINDING_TOPIC,
    findings: enqueued.map((e) => ({ findingId: e.findingId, eventKey: e.eventKey })),
    eventKeys: enqueued.map((e) => e.eventKey),
    syncedAt: new Date().toISOString(),
  };
  return { payload, queued: enqueued.filter((e) => e.inserted).length };
}

/**
 * Execute DOPAMS sync for a forensic case: re-enqueue its publishable findings and record an OUTBOUND sync event.
 */
export async function syncToDopams(caseId: string, _userId: string, idempotencyKey?: string, correlationId?: string | null): Promise<Record<string, unknown>> {
  const result = await inTransaction(async (client) => {
    const { payload, queued } = await enqueueCase(client, caseId, correlationId);
    const status = await outboxStatus(client, payload.eventKeys);
    const ev = await client.query(
      `INSERT INTO dopams_sync_event (case_id, sync_type, direction, status, payload_jsonb, idempotency_key, correlation_id, completed_at)
       VALUES ($1, 'FINDINGS', 'OUTBOUND', $2, $3, $4, $5, $6)
       RETURNING sync_event_id`,
      [caseId, status, JSON.stringify(payload), idempotencyKey || null, correlationId || null, status === SYNC_SENT ? new Date() : null],
    );
    return { syncEventId: ev.rows[0].sync_event_id as string, status, events: payload.eventKeys.length, queued };
  });
  kickOutboxRelay();
  return result;
}

/** Moves QUEUED outbound sync events whose events are all published to SENT (status derived from the outbox). */
export async function refreshSyncStatuses(): Promise<number> {
  const r = await query(
    `UPDATE dopams_sync_event e SET status = '${SYNC_SENT}', completed_at = NOW()
      WHERE e.status = '${SYNC_QUEUED}' AND e.direction = 'OUTBOUND'
        AND NOT EXISTS (
          SELECT 1 FROM event_outbox o
           WHERE o.topic = $1 AND o.published_at IS NULL
             AND o.event_key IN (SELECT jsonb_array_elements_text(COALESCE(e.payload_jsonb->'eventKeys', '[]'::jsonb))))`,
    [FINDING_TOPIC],
  );
  return r.rowCount ?? 0;
}

/**
 * Re-enqueues one sync event's case (a legacy FAILED row, or a QUEUED row whose events are still pending), updates the
 * row's payload and outbox-derived status, and kicks the relay.
 */
export async function requeueSyncEvent(syncEventId: string, correlationId?: string | null): Promise<Record<string, unknown>> {
  const result = await inTransaction(async (client) => {
    const row = await client.query(`SELECT case_id FROM dopams_sync_event WHERE sync_event_id = $1 FOR UPDATE`, [syncEventId]);
    const caseId = row.rows[0]?.case_id as string | undefined;
    if (!caseId) throw new SyncCaseNotFoundError(String(caseId));
    const { payload, queued } = await enqueueCase(client, caseId, correlationId);
    const status = await outboxStatus(client, payload.eventKeys);
    await client.query(
      `UPDATE dopams_sync_event
          SET status = $2, payload_jsonb = $3, error_message = NULL, next_retry_at = NULL,
              retry_count = COALESCE(retry_count, 0) + 1,
              completed_at = COALESCE($4::timestamptz, completed_at)
        WHERE sync_event_id = $1`,
      [syncEventId, status, JSON.stringify(payload), status === SYNC_SENT ? new Date() : null],
    );
    return { syncEventId, status, events: payload.eventKeys.length, queued };
  });
  kickOutboxRelay();
  return result;
}

/**
 * Retry-all: re-enqueues every due FAILED outbound sync (rows from before the event backbone) and kicks the relay for
 * the QUEUED ones. Returns the number of sync events re-enqueued.
 */
export async function retryFailedSyncs(): Promise<number> {
  await refreshSyncStatuses();
  const due = await query(
    `SELECT sync_event_id FROM dopams_sync_event
      WHERE direction = 'OUTBOUND' AND case_id IS NOT NULL
        AND (status = 'FAILED' AND (next_retry_at IS NULL OR next_retry_at <= NOW()))
      ORDER BY next_retry_at NULLS FIRST
      LIMIT 10`,
  );
  let retried = 0;
  for (const r of due.rows) {
    try {
      await requeueSyncEvent(r.sync_event_id);
      retried++;
    } catch {
      // the case no longer exists: the row stays FAILED
    }
  }
  kickOutboxRelay();
  return retried;
}
