// Read-side API (ADR-006 D-P5-4). Platform access token for audience read-models (Bearer or the edge cookie
// pp_at_read-models, verified by api-core createPlatformTokenAuth); any role reads, no role → 403 READ_FORBIDDEN.
//   GET /api/v1/case360/:caseId   caseId "fir:<fir_id>" → Case360 v2; 404 CASE_NOT_FOUND when absent or out of scope
//   GET /api/v1/search?q=&kind=&limit=   q 1..100 characters, kind fir|finding|entity, limit 1..50 (default 20)
// Every Case360 read (producer read-models) and every search (producer search) emits audit.event.v1 through the outbox,
// actor = the reading officer. Error bodies are {error:{code, message}}. Responses never include a fingerprint.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { auditCorrelationId } from "@puda/api-core";
import { READ_MODELS_SERVICE, SEARCH_SERVICE, writeReadAudit, type ReadAudit } from "./events";
import { readCase360, search, SEARCH_KINDS, type SearchKind } from "./read-model";
import { tokenScope } from "./scope";

const CASE_ID_RE = /^fir:[1-9]\d{0,17}$/;
/** @fastify/rate-limit per-route limit (the plugin's config typing is not in this closure). */
const READ_LIMIT = { rateLimit: { max: 600, timeWindow: "1 minute" } } as Record<string, unknown>;

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message } });
}

interface Principal {
  sub: string;
  roles: string[];
  scope: string[];
  nodes: string[];
}

function principal(request: FastifyRequest): Principal | null {
  const u = request.authUser;
  if (!u) return null;
  const nodes = u.platformScope?.nodes ? [...u.platformScope.nodes] : [...(u.scopePaths ?? [])];
  return { sub: String(u.userId), roles: [...(u.roles ?? [])], scope: tokenScope(nodes), nodes };
}

/** Parsed search query, or the reason it is a 400. */
export function parseSearchQuery(query: Record<string, unknown>): { ok: true; text: string; kind: SearchKind | null; limit: number } | { ok: false; message: string } {
  const q = query.q;
  if (typeof q !== "string" || q.trim().length < 1 || q.length > 100) return { ok: false, message: "q must be 1 to 100 characters" };
  const kind = query.kind;
  if (kind !== undefined && (typeof kind !== "string" || !(SEARCH_KINDS as readonly string[]).includes(kind)))
    return { ok: false, message: "kind must be fir, finding or entity" };
  const limitRaw = query.limit;
  let limit = 20;
  if (limitRaw !== undefined) {
    if (typeof limitRaw !== "string" || !/^\d{1,2}$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > 50)
      return { ok: false, message: "limit must be an integer from 1 to 50" };
    limit = Number(limitRaw);
  }
  return { ok: true, text: q, kind: (kind as SearchKind | undefined) ?? null, limit };
}

export function registerReadSideRoutes(app: FastifyInstance, o: { pool: Pool; afterAudit?: () => void }): void {
  const reader = (request: FastifyRequest, reply: FastifyReply): Principal | null => {
    const p = principal(request);
    if (!p) {
      void fail(reply, 401, "TOKEN_MISSING", "A platform access token is required");
      return null;
    }
    if (p.roles.length === 0) {
      void fail(reply, 403, "READ_FORBIDDEN", "No role on read-models");
      return null;
    }
    return p;
  };

  /** Writes the read's audit.event.v1; a failure to audit fails the read (no unaudited read is served). */
  const audit = async (request: FastifyRequest, p: Principal, a: Omit<ReadAudit, "actorSub" | "scopeNodes" | "correlationId">) => {
    await writeReadAudit(o.pool, { ...a, actorSub: p.sub, scopeNodes: p.nodes, correlationId: auditCorrelationId(request.id) });
    o.afterAudit?.();
  };

  app.get<{ Params: { caseId: string } }>("/api/v1/case360/:caseId", { config: READ_LIMIT }, async (request, reply) => {
    const p = reader(request, reply);
    if (!p) return reply;
    const caseId = request.params.caseId;
    const view = CASE_ID_RE.test(caseId) ? await readCase360(o.pool, caseId, p.scope) : null;
    await audit(request, p, {
      producer: READ_MODELS_SERVICE,
      action: "case360.read",
      outcome: view ? "success" : "error",
      ...(view ? {} : { reasonCode: "CASE_NOT_FOUND" }),
      resourceType: "case360",
      resourceId: caseId,
    });
    return view ?? fail(reply, 404, "CASE_NOT_FOUND", "Case not found");
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/v1/search", { config: READ_LIMIT }, async (request, reply) => {
    const p = reader(request, reply);
    if (!p) return reply;
    const parsed = parseSearchQuery(request.query ?? {});
    if (!parsed.ok) {
      await audit(request, p, { producer: SEARCH_SERVICE, action: "search.query", outcome: "error", reasonCode: "VALIDATION_ERROR", resourceType: "search", resourceId: "invalid" });
      return fail(reply, 400, "VALIDATION_ERROR", parsed.message);
    }
    const results = await search(o.pool, { text: parsed.text, kind: parsed.kind, limit: parsed.limit }, p.scope);
    // The query text is never audited or logged (an officer may type anything); the kind is.
    await audit(request, p, { producer: SEARCH_SERVICE, action: "search.query", outcome: "success", resourceType: "search", resourceId: parsed.kind ?? "all" });
    return { results };
  });
}
