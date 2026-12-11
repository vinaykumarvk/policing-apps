// SU-AUDIT-WRITER (LLD FR-004 §4.7; NFR-5; TS-AUDIT-01). kavach.audit_event is append-only (AUDIT_APPEND_ONLY trigger;
// the runtime logins hold SELECT, INSERT only — CAV-B05). A failed write is logged and never fails the request.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { inAuditTransaction, logError, type AuditDb, type Queryable } from "@puda/api-core";
import { principalFromSession } from "./auth/principal";
import { enqueueKavachAudit } from "./events/audit-events";
import { kickOutboxRelay } from "./events/outbox-relay";

export type AuditOutcome = "ALLOWED" | "DENIED" | "ERROR";

export interface AuditEvent {
  actorUserId: string;
  action: string;
  resource: string;
  scopePaths: string[];
  outcome: AuditOutcome;
  requestId?: string;
  /** never SQL rows, question text, image bytes or tokens */
  detail?: Record<string, unknown>;
}

declare module "fastify" {
  interface FastifyContextConfig {
    /** auth-matrix audit_action of the route (e.g. "query.run"); routes without it are not audited by the hook */
    auditAction?: string;
  }
  interface FastifyRequest {
    auditDetail?: Record<string, unknown>;
    /** explicit outcome when the status code alone does not say it (e.g. 422 IMAGE_REJECTED is a DENIED upload, TC-006-20) */
    auditOutcome?: AuditOutcome;
  }
}

export type AuditWriter = (e: AuditEvent) => Promise<void>;

/**
 * A pg client (e.g. inside the caller's BEGIN … COMMIT) as a writer target: the writer's rows join that transaction
 * behind a savepoint. (pg's PoolClient.connect() is the client's own connect, not a pool's, so it is not passed as is.)
 */
export function txClient(client: { query: Queryable["query"] }): AuditDb {
  return { query: (text: string, params?: unknown[]) => client.query(text, params as never), release: () => undefined } as AuditDb;
}

/**
 * ADR-006 D-P4-4: the row and its audit.event.v1 (kavach.event_outbox) commit together — `db` is a pool (own
 * transaction, relay kicked after the commit) or a client (a savepoint inside the caller's transaction; a bare client
 * gets its own BEGIN … COMMIT).
 */
export function createAuditWriter(db: AuditDb): AuditWriter {
  const ownsTransaction = typeof db.release !== "function";
  return async (e) => {
    try {
      await inAuditTransaction(db, async (client) => {
        const r = await client.query(
          `INSERT INTO kavach.audit_event (actor_user_id, action, resource, scope_paths, outcome, request_id, detail)
           VALUES ($1, $2, $3, $4::ltree[], $5, $6, $7::jsonb) RETURNING audit_id`,
          [e.actorUserId, e.action, e.resource, e.scopePaths, e.outcome, e.requestId ?? null, JSON.stringify(e.detail ?? {})],
        );
        await enqueueKavachAudit(client, { ...e, auditId: String(r.rows[0].audit_id) });
      });
      if (ownsTransaction) kickOutboxRelay();
    } catch (err) {
      logError("AUDIT_WRITE_FAILED", { action: e.action, resource: e.resource, error: (err as Error).message });
    }
  };
}

export function outcomeOf(statusCode: number): AuditOutcome {
  if (statusCode >= 200 && statusCode < 300) return "ALLOWED";
  if (statusCode === 401 || statusCode === 403 || statusCode === 429) return "DENIED";
  return "ERROR";
}

/**
 * onResponse hook: one audit_event for every response of a route whose config sets `auditAction`, denials included.
 * actor = principal username or "anonymous"; scope = principal scope or []; resource = "<METHOD> <routerPath>".
 */
export function registerAuditHook(app: FastifyInstance, write: AuditWriter): void {
  app.addHook("onResponse", async (request: FastifyRequest, reply) => {
    const action = request.routeOptions?.config?.auditAction;
    if (!action) return;
    const principal = principalFromSession(request.authUser);
    await write({
      actorUserId: principal?.username ?? "anonymous",
      action,
      resource: `${request.method} ${request.routeOptions.url ?? request.url.split("?")[0]}`,
      scopePaths: principal?.scopePaths ?? [],
      outcome: request.auditOutcome ?? outcomeOf(reply.statusCode),
      requestId: request.id,
      detail: request.auditDetail ?? {},
    });
  });
}
