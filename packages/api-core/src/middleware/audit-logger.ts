import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { QueryFn } from "../types";
import { redactValue } from "../logging/redact";
import { auditOutcomeOfStatus, auditPrincipal, inAuditTransaction, type AuditEventInput } from "../events/audit";
import type { Queryable } from "../events/outbox";

declare module "fastify" {
  interface FastifyContextConfig {
    /** PPB-004 (AM-PPB004): the generic audit row records `{ bodyOmitted: true }` instead of the request body. */
    auditOmitBody?: boolean;
  }
}

/**
 * ADR-006 D-P4-4: with `events`, the audit row and its audit.event.v1 outbox row are written in one transaction on a
 * client from `getClient` (the row's id comes back via RETURNING <idColumn>); `afterCommit` then kicks the relay.
 */
export interface AuditLoggerEvents {
  getClient: () => Promise<Queryable & { release(err?: unknown): void }>;
  /** primary key of the audit table (default audit_id) */
  idColumn?: string;
  /** enqueues audit.event.v1 for the row on `client` (the service's own outbox) */
  enqueue: (client: Queryable, input: AuditEventInput) => Promise<unknown>;
  afterCommit?: () => void;
}

export interface AuditLoggerConfig {
  queryFn: QueryFn;
  tableName?: string;
  skipReadPaths?: string[];
  events?: AuditLoggerEvents;
}

// ADR-006 D-P4-4: POST /internal/outbox/sweep (Cloud Scheduler, OIDC) is infrastructure like the probes — auditing it
// would add an audit point per sweep (R-P4-4: no new audit points) and feed the outbox it drains.
const SKIP_PATHS = ["/health", "/ready", "/internal/outbox/sweep"];

const DEFAULT_SKIP_READ_PATHS = ["/health", "/ready", "/docs", "/api/v1/config/", "/api/v1/dashboard/"];

const METHOD_TO_EVENT: Record<string, string> = {
  POST: "CREATE",
  PUT: "UPDATE",
  PATCH: "UPDATE",
  DELETE: "DELETE",
  GET: "READ",
};

function extractEntityInfo(url: string): { entityType: string | null; entityId: string | null } {
  const path = url.split("?")[0];
  const segments = path.split("/").filter(Boolean);

  let entityType: string | null = null;
  let entityId: string | null = null;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "api" || /^v\d+$/.test(seg)) continue;

    if (!entityType) {
      entityType = seg;
      continue;
    }

    if (/^[0-9a-f-]{8,}$/i.test(seg) || /^\d+$/.test(seg)) {
      entityId = seg;
      break;
    }

    entityType = seg;
  }

  return { entityType, entityId };
}

export function createAuditLogger(config: AuditLoggerConfig) {
  const {
    queryFn,
    tableName = "audit_event",
    skipReadPaths = DEFAULT_SKIP_READ_PATHS,
    events,
  } = config;
  const idColumn = events?.idColumn ?? "audit_id";
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(idColumn)) throw new Error(`createAuditLogger: invalid idColumn ${JSON.stringify(idColumn)}`);

  let consecutiveAuditFailures = 0;
  const MAX_AUDIT_FAILURES = 5;

  function register(app: FastifyInstance): void {
    // Circuit breaker: block mutations when audit logging is unavailable (disabled in test)
    const isTest = process.env.NODE_ENV === "test" || process.env.VITEST === "true";
    app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
      if (!isTest && consecutiveAuditFailures >= MAX_AUDIT_FAILURES) {
        const mutationMethods = ["POST", "PUT", "PATCH", "DELETE"];
        if (mutationMethods.includes(request.method)) {
          const urlPath = request.url.split("?")[0];
          if (!SKIP_PATHS.some((p) => urlPath === p || urlPath.startsWith(p))) {
            reply.code(503).send({ error: "AUDIT_UNAVAILABLE", message: "Audit logging is unavailable. Mutations are blocked.", statusCode: 503 });
          }
        }
      }
    });

    app.addHook("onResponse", async (request: FastifyRequest, reply: FastifyReply) => {
      const method = request.method;
      const eventType = METHOD_TO_EVENT[method];
      if (!eventType) return;

      const urlPath = request.url.split("?")[0];

      if (eventType === "READ") {
        if (skipReadPaths.some((p) => urlPath === p || urlPath.startsWith(p))) return;
      } else {
        if (SKIP_PATHS.some((p) => urlPath === p || urlPath.startsWith(p))) return;
      }

      try {

        const actorId = (request as any).authUser?.userId ?? "00000000-0000-0000-0000-000000000000";
        const actorRole = (request as any).authUser?.roles?.join(",") || null;
        const { entityType, entityId } = extractEntityInfo(request.url);

        let payloadSummary: string | null = null;
        // PPB-004 (AM-PPB004): a route whose body is free document content (config.auditOmitBody) never has it copied
        // into the generic audit row; the route writes its own entry with a content hash instead.
        const omitBody = request.routeOptions?.config?.auditOmitBody === true;
        if (omitBody) {
          payloadSummary = JSON.stringify({ bodyOmitted: true });
        } else if (request.body) {
          const full = JSON.stringify(redactValue(request.body));
          if (full.length > 4000) {
            app.log.warn({ originalSize: full.length, url: request.url }, "AUDIT_PAYLOAD_TRUNCATED");
          }
          payloadSummary = full.slice(0, 4000);
        }

        const sql = `INSERT INTO ${tableName}
             (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, ip_address, request_id, actor_role, response_status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())`;
        const params = [entityType || "unknown", entityId || "00000000-0000-0000-0000-000000000000", eventType, "SYSTEM_AUDIT", actorId, payloadSummary, request.ip, request.id, actorRole, reply.statusCode];
        if (events) {
          await inAuditTransaction({ connect: events.getClient, query: queryFn as Queryable["query"] }, async (client) => {
            const r = await client.query(`${sql} RETURNING ${idColumn} AS audit_id`, params);
            await events.enqueue(client, {
              auditId: String(r.rows[0].audit_id),
              action: eventType,
              outcome: auditOutcomeOfStatus(reply.statusCode),
              resourceType: entityType || "unknown",
              resourceId: entityId,
              ...auditPrincipal((request as any).authUser),
              correlationId: request.id,
            });
          });
          events.afterCommit?.();
        } else {
          await queryFn(sql, params);
        }

        consecutiveAuditFailures = 0;
      } catch (err) {
        consecutiveAuditFailures++;
        app.log.error(
          { error: (err as Error).message, consecutiveFailures: consecutiveAuditFailures, url: request.url },
          "AUDIT_LOG_FAILURE"
        );
      }
    });
  }

  return { register };
}

export type AuditLogger = ReturnType<typeof createAuditLogger>;
