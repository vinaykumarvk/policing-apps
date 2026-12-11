import { createAuditLogger } from "@puda/api-core";
import { pool, query } from "../db";
import { enqueueAuditEvent } from "../services/audit-events";
import { kickOutboxRelay } from "../services/event-relay";

// ADR-006 D-P4-4: each generic audit_event row and its audit.event.v1 commit in one transaction; the relay is kicked after.
const auditLogger = createAuditLogger({
  queryFn: query,
  events: { getClient: () => pool.connect(), idColumn: "audit_event_id", enqueue: enqueueAuditEvent, afterCommit: kickOutboxRelay },
});

export function registerAuditLogger(app: import("fastify").FastifyInstance) {
  auditLogger.register(app);
}
