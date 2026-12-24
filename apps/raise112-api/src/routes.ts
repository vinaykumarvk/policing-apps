import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { logInfo } from "@puda/api-core";
import { knownRoles, PURPOSE_FIELDS, viewFor } from "./access";
import { verifyAudit, writeAudit } from "./audit";
import { visibleIncidents, type Caller, type VisibleIncident } from "./incidents";

/** RAISE-112 serves one police force. platform-api refuses other tenants a token; this is the second barrier. */
export const RAISE_TENANT = "telangana-police";
const UUID = "^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$";
const LIST_FIELDS = ["category", "place", "weapon", "safetyWarning"] as const;

function caller(request: FastifyRequest): Caller {
  const u = request.authUser;
  return { userId: u?.userId ?? "", roles: knownRoles(u?.roles), scope: u?.scopePaths ?? [] };
}

const deny = (reply: FastifyReply) => reply.code(403).send({ error: { code: "FORBIDDEN", message: "Your role cannot do this" } });
const head = (i: VisibleIncident) => ({ incidentId: i.incidentId, areaPath: i.areaPath, receivedAt: i.receivedAt, updatedAt: i.updatedAt, isDemo: i.isDemo });

export function registerRaiseRoutes(app: FastifyInstance, d: { pool: Pool }): void {
  app.addHook("preHandler", async (request, reply) => {
    if (!request.routeOptions.url?.startsWith("/api/")) return; // /health and /ready have no user
    reply.header("cache-control", "no-store");
    if (request.authUser?.tenant === RAISE_TENANT) return;
    const c = caller(request);
    await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "TENANT_CHECK", entityType: "app", outcome: "DENIED" });
    return deny(reply);
  });

  app.get("/api/v1/auth/me", async (request) => {
    const c = caller(request);
    return { userId: c.userId, username: request.authUser?.username, roles: c.roles, scope: c.scope };
  });

  app.get<{ Querystring: { limit?: number } }>(
    "/api/v1/incidents",
    { schema: { querystring: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 100 } } } } },
    async (request) => {
      const c = caller(request);
      const rows = await visibleIncidents(d.pool, c, { limit: request.query.limit });
      await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "INCIDENT_LIST", entityType: "incident", outcome: "ALLOWED", detail: { count: rows.length } });
      return {
        incidents: rows.map((i) => {
          const v = viewFor(i.via, i.data, null).data;
          return { ...head(i), data: Object.fromEntries(LIST_FIELDS.filter((f) => f in v).map((f) => [f, v[f]])) };
        }),
      };
    },
  );

  // POST, so the purpose stays out of the address. The view is recorded first: if the record fails, nothing is shown.
  app.post<{ Params: { id: string }; Body: { purpose?: string } | null }>(
    "/api/v1/incidents/:id/view",
    {
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string", pattern: UUID } } },
        body: { type: ["object", "null"], additionalProperties: false, properties: { purpose: { type: "string", maxLength: 300 } } },
      },
    },
    async (request, reply) => {
      const c = caller(request);
      const purpose = request.body?.purpose?.trim() ?? null;
      if (purpose !== null && (purpose.length < 5 || /[\u0000-\u0008\u000e-\u001f\u007f]/.test(purpose))) {
        return reply.code(400).send({ error: { code: "PURPOSE_INVALID", message: "Give a reason of at least 5 characters" } });
      }
      const [i] = await visibleIncidents(d.pool, c, { incidentId: request.params.id, limit: 1 });
      if (!i) {
        await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "INCIDENT_VIEW", entityType: "incident", entityId: request.params.id, outcome: "DENIED", purpose });
        // the same answer for "missing" and "not yours"
        return reply.code(404).send({ error: { code: "INCIDENT_NOT_FOUND", message: "No such incident in your work" } });
      }
      const view = viewFor(i.via, i.data, purpose);
      await writeAudit(d.pool, {
        actorId: c.userId, roles: c.roles, action: "INCIDENT_VIEW", entityType: "incident", entityId: i.incidentId, outcome: "ALLOWED", purpose,
        detail: { via: i.via, fields: Object.keys(view.data).sort() },
      });
      const purposeNeeded = !purpose && viewFor(i.via, i.data, "check").withheld.length < view.withheld.length;
      return { ...head(i), ...view, purposeNeededFor: purposeNeeded ? PURPOSE_FIELDS.filter((f) => view.withheld.includes(f)) : [] };
    },
  );

  app.get("/api/v1/audit/check", async (request, reply) => {
    const c = caller(request);
    if (!c.roles.includes("administrator")) {
      await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "AUDIT_CHECK", entityType: "audit", outcome: "DENIED" });
      return deny(reply);
    }
    const r = await verifyAudit(d.pool);
    // a copy outside the database: rows cut off the end show up as a smaller count or another head
    logInfo("raise112 audit chain checked", { events: r.events, head_hash: r.headHash, first_bad: r.firstBad });
    return { ...r, intact: r.firstBad === null };
  });
}
