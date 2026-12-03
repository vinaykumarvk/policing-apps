// Query routes (LLD FR-004 §10; contracts kavachAskQuestion AUTH-KAV-QUERY-001, kavachQueryHistory AUTH-KAV-QUERY-002,
// kavachGetQuery AUTH-KAV-QUERY-003). POST /api/v1/query is registered by api-core createNlQueryRoutes in pipeline mode
// (AT-FR004-14: the extended shared pipeline, not a parallel one); history and get are own-rows only (SR-OWN).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createNlQueryRoutes, sendApiError, type NlQueryRouteDeps, type QueryFn } from "@puda/api-core";
import { KavachHttpError } from "../auth/principal";
import { nlPrincipalFromRequest, QUERY_ROLES } from "../query/kavach-nl-deps";
import { decodeCursor, getOwnQuery, queryHistory } from "../query/query-log";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const historySchema = {
  querystring: {
    type: "object",
    additionalProperties: false,
    properties: {
      limit: { type: "string", pattern: "^[0-9]{1,3}$" },
      cursor: { type: "string", maxLength: 200 },
    },
  },
};

const getSchema = {
  params: { type: "object", required: ["queryId"], additionalProperties: false, properties: { queryId: { type: "string", maxLength: 64 } } },
};

/** Own-rows routes: an authenticated officer/analyst role; no scope needed (SR-OWN). */
function ownPrincipal(request: FastifyRequest) {
  const p = nlPrincipalFromRequest(request);
  if (!p) throw new KavachHttpError(401, "AUTHENTICATION_REQUIRED", "Authentication required");
  if (!p.roles.some((r) => QUERY_ROLES.includes(r))) throw new KavachHttpError(403, "FORBIDDEN", "Your role cannot use the query console");
  return p;
}

export async function registerQueryRoutes(app: FastifyInstance, deps: { nl: NlQueryRouteDeps; kavachQueryFn: QueryFn }): Promise<void> {
  await app.register(createNlQueryRoutes(deps.nl)); // POST /api/v1/query (kavachAskQuestion)

  await app.register(async (scope) => {
    scope.setErrorHandler((error, request, reply) => {
      if (error instanceof KavachHttpError) return sendApiError(reply, error.statusCode, error.code, error.message, { requestId: String(request.id) });
      throw error;
    });

    scope.get("/api/v1/query/history", { schema: historySchema }, async (request: FastifyRequest, reply: FastifyReply) => {
      const p = ownPrincipal(request);
      const q = request.query as { limit?: string; cursor?: string };
      const limit = q.limit === undefined ? 50 : Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return sendApiError(reply, 400, "VALIDATION_ERROR", "limit must be 1..200", { requestId: String(request.id) });
      let cursor: { t: string; i: string } | null = null;
      if (q.cursor !== undefined) {
        cursor = decodeCursor(q.cursor);
        if (!cursor) return sendApiError(reply, 400, "VALIDATION_ERROR", "cursor is not valid", { requestId: String(request.id) });
      }
      return queryHistory(deps.kavachQueryFn, p.userId, limit, cursor);
    });

    scope.get("/api/v1/query/:queryId", { schema: getSchema }, async (request: FastifyRequest, reply: FastifyReply) => {
      const p = ownPrincipal(request);
      const { queryId } = request.params as { queryId: string };
      if (!UUID_RE.test(queryId)) return sendApiError(reply, 400, "VALIDATION_ERROR", "queryId must be a uuid", { requestId: String(request.id) });
      const rec = await getOwnQuery(deps.kavachQueryFn, queryId.toLowerCase(), p.userId);
      if (!rec) return sendApiError(reply, 404, "NOT_FOUND", "Query not found", { requestId: String(request.id) }); // another user's id ≡ missing
      return rec;
    });
  });
}
