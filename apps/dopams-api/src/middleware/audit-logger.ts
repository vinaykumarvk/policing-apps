import { createAuditLogger } from "@puda/api-core";
import { pool, query } from "../db";
import { enqueueAuditEvent } from "../events/audit-events";
import { kickOutboxRelay } from "../events/event-relay";

// ADR-006 D-P4-4: each audit_event row and its audit.event.v1 outbox row commit in one transaction.
const auditLogger = createAuditLogger({
  queryFn: query,
  events: { getClient: () => pool.connect(), idColumn: "audit_id", enqueue: enqueueAuditEvent, afterCommit: kickOutboxRelay },
});

export function registerAuditLogger(app: import("fastify").FastifyInstance) {
  auditLogger.register(app);
}
