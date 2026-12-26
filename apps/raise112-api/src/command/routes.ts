import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { isWithinScope } from "@policing-platform/authz";
import type { SourceConfigs } from "@puda/api-integrations";
import { COMMAND_ROLES } from "../access";
import { writeAudit } from "../audit";
import type { Caller } from "../incidents";
import { BANDS } from "../risk/score";
import type { RoadMap } from "../routing/roads";
import { CATEGORIES } from "../understanding/vocabulary";
import { HotspotFinder } from "./hotspots";
import { commandMap, PERIOD_HOURS, type MapFilter } from "./map";

const AREA = { type: "string", pattern: "^[a-z0-9_]+(\\.[a-z0-9_]+)*$", maxLength: 200 };
export function registerCommandRoutes(app: FastifyInstance, d: { pool: Pool; sources: SourceConfigs; roads: RoadMap | null; caller: (r: FastifyRequest) => Caller; deny: (r: FastifyReply) => FastifyReply }): void {
  const hotspots = new HotspotFinder(d.sources, d.roads);
  /** The caller, when their role has a command centre and the area asked for lies inside their posting. A refusal is on record. */
  const allowed = async (request: FastifyRequest, reply: FastifyReply, action: string, area?: string): Promise<Caller | null> => {
    const c = d.caller(request);
    if (c.scope.length && c.roles.some((r) => COMMAND_ROLES.includes(r)) && (!area || isWithinScope(area, c.scope))) return c;
    await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action, entityType: "app", outcome: "DENIED", detail: area ? { area } : undefined });
    d.deny(reply);
    return null;
  };

  app.post<{ Body: MapFilter }>(
    "/api/v1/command/map",
    { schema: { body: { type: "object", additionalProperties: false, required: ["hours"], properties: { hours: { enum: [...PERIOD_HOURS] }, area: AREA, category: { enum: [...CATEGORIES] }, bands: { type: "array", minItems: 1, maxItems: 4, uniqueItems: true, items: { enum: [...BANDS] } } } } } },
    async (request, reply) => {
      const c = await allowed(request, reply, "COMMAND_MAP", request.body.area);
      if (!c) return reply;
      const m = await commandMap(d.pool, d.sources, c, request.body);
      await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "COMMAND_MAP", entityType: "incident", outcome: "ALLOWED", detail: { ...request.body, count: m.incidents.length, ...(m.readings.length ? { sightings_of: [...new Set(m.readings.map((r) => r.incidentId))] } : {}) } });
      return m;
    },
  );
  app.post<{ Body: { area?: string } }>(
    "/api/v1/command/hotspots",
    { schema: { body: { type: "object", additionalProperties: false, properties: { area: AREA } } } },
    async (request, reply) => {
      const { area } = request.body;
      const c = await allowed(request, reply, "COMMAND_HOTSPOTS", area);
      if (!c) return reply;
      const h = await hotspots.find(area ? [area] : c.scope);
      await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "COMMAND_HOTSPOTS", entityType: "app", outcome: "ALLOWED", detail: { ...(area ? { area } : {}), count: h.hotspots.length } });
      return h;
    },
  );
  // the roads that the screen draws its map from: nothing about any incident, and no map company is asked. Only a refusal is on record
  app.get("/api/v1/command/roads", async (request, reply) => {
    if (!(await allowed(request, reply, "COMMAND_ROADS"))) return reply;
    reply.header("cache-control", "private, max-age=86400");
    return d.roads ? d.roads.background() : { box: null, asOf: null, source: null, lines: [] };
  });
}
