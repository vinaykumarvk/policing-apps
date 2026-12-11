// Entity Registry review API (ADR-006 D-P5-3). Platform access token for audience entity-registry (Bearer or the edge
// cookie pp_at_entity-registry, verified by api-core createPlatformTokenAuth). Any role reads; role reviewer decides,
// otherwise 403 ENTITY_REVIEW_FORBIDDEN. An id outside the caller's scope answers 404 exactly like an unknown id.
// Responses never include a fingerprint. Error bodies are {error:{code, message}}.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { auditCorrelationId } from "@puda/api-core";
import {
  acceptCandidate,
  getEntity,
  getEntityBySource,
  listCandidates,
  RegistryError,
  rejectCandidate,
  revertMerge,
  type Officer,
} from "./registry";
import { tokenScope } from "./scope";

export const REVIEWER_ROLE = "reviewer";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECORD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SERVICE_RE = /^[a-z][a-z-]{0,63}$/;
/**
 * @fastify/rate-limit per-route limits (the plugin's config typing is not in this closure). Reads are polled by the
 * review queue: a higher limit than the chassis default.
 */
const READ_LIMIT = { rateLimit: { max: 600, timeWindow: "1 minute" } } as Record<string, unknown>;
const WRITE_LIMIT = { rateLimit: { max: 120, timeWindow: "1 minute" } } as Record<string, unknown>;

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message } });
}

function principal(request: FastifyRequest): { sub: string; roles: string[]; scope: string[]; nodes: string[] } | null {
  const u = request.authUser;
  if (!u) return null;
  const nodes = u.platformScope?.nodes ? [...u.platformScope.nodes] : [...(u.scopePaths ?? [])];
  return { sub: String(u.userId), roles: [...(u.roles ?? [])], scope: tokenScope(nodes), nodes };
}

function reasonOf(body: unknown): string | null {
  const r = (body as { reason?: unknown } | null)?.reason;
  if (typeof r !== "string") return null;
  const t = r.trim();
  return t.length >= 3 && t.length <= 500 ? t : null;
}

async function inTransaction<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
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

export function registerRegistryRoutes(app: FastifyInstance, o: { pool: Pool; afterCommit?: () => void }): void {
  /** Reads: any role on the audience. */
  const reader = (request: FastifyRequest, reply: FastifyReply) => {
    const p = principal(request);
    if (!p) {
      void fail(reply, 401, "TOKEN_MISSING", "A platform access token is required");
      return null;
    }
    if (p.roles.length === 0) {
      void fail(reply, 403, "ENTITY_READ_FORBIDDEN", "No role on the entity registry");
      return null;
    }
    return p;
  };

  /** Decisions: role reviewer and a reason of 3..500 characters. */
  const decide = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
    notFound: string,
    run: (client: PoolClient, id: string, officer: Officer, reason: string) => Promise<unknown>,
  ) => {
    const p = principal(request);
    if (!p) return fail(reply, 401, "TOKEN_MISSING", "A platform access token is required");
    if (!p.roles.includes(REVIEWER_ROLE)) return fail(reply, 403, "ENTITY_REVIEW_FORBIDDEN", "Role reviewer is required for this decision");
    const reason = reasonOf(request.body);
    if (reason === null) return fail(reply, 400, "VALIDATION_ERROR", "reason must be a string of 3 to 500 characters");
    const id = request.params.id;
    if (!UUID_RE.test(id)) return fail(reply, 404, notFound, "Not found");
    const officer: Officer = { sub: p.sub, scope: p.scope, scopeNodes: p.nodes, correlationId: auditCorrelationId(request.id) };
    try {
      const out = await inTransaction(o.pool, (c) => run(c, id.toLowerCase(), officer, reason));
      o.afterCommit?.();
      return reply.code(200).send(out);
    } catch (e) {
      if (e instanceof RegistryError) return fail(reply, e.statusCode, e.code, e.message);
      throw e;
    }
  };

  app.get<{ Querystring: Record<string, string | undefined> }>("/api/v1/candidates", { config: READ_LIMIT }, async (request, reply) => {
    const p = reader(request, reply);
    if (!p) return reply;
    const q = request.query ?? {};
    const status = q.status ?? "open";
    const basis = q.basis ?? "strong";
    const limitRaw = q.limit ?? "50";
    if (!["open", "accepted", "rejected"].includes(status)) return fail(reply, 400, "VALIDATION_ERROR", "status must be open, accepted or rejected");
    if (!["strong", "weak", "all"].includes(basis)) return fail(reply, 400, "VALIDATION_ERROR", "basis must be strong, weak or all");
    if (!/^\d{1,3}$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > 200) return fail(reply, 400, "VALIDATION_ERROR", "limit must be an integer from 1 to 200");
    const candidates = await listCandidates(
      o.pool,
      { status: status as "open" | "accepted" | "rejected", basis: basis as "strong" | "weak" | "all", limit: Number(limitRaw) },
      p.scope,
    );
    return { candidates };
  });

  app.post<{ Params: { id: string } }>("/api/v1/candidates/:id/accept", { config: WRITE_LIMIT }, (request, reply) =>
    decide(request, reply, "CANDIDATE_NOT_FOUND", (c, id, officer, reason) => acceptCandidate(c, id, officer, reason)),
  );
  app.post<{ Params: { id: string } }>("/api/v1/candidates/:id/reject", { config: WRITE_LIMIT }, (request, reply) =>
    decide(request, reply, "CANDIDATE_NOT_FOUND", (c, id, officer, reason) => rejectCandidate(c, id, officer, reason)),
  );
  app.post<{ Params: { id: string } }>("/api/v1/merges/:id/revert", { config: WRITE_LIMIT }, (request, reply) =>
    decide(request, reply, "MERGE_NOT_FOUND", (c, id, officer, reason) => revertMerge(c, id, officer, reason)),
  );

  app.get<{ Params: { id: string } }>("/api/v1/entities/:id", { config: READ_LIMIT }, async (request, reply) => {
    const p = reader(request, reply);
    if (!p) return reply;
    const id = request.params.id;
    const e = UUID_RE.test(id) ? await getEntity(o.pool, id.toLowerCase(), p.scope) : null;
    return e ?? fail(reply, 404, "ENTITY_NOT_FOUND", "Entity not found");
  });

  app.get<{ Params: { service: string; recordId: string } }>("/api/v1/entities/by-source/:service/:recordId", { config: READ_LIMIT }, async (request, reply) => {
    const p = reader(request, reply);
    if (!p) return reply;
    const { service, recordId } = request.params;
    const e = SERVICE_RE.test(service) && RECORD_ID_RE.test(recordId) ? await getEntityBySource(o.pool, service, recordId, p.scope) : null;
    return e ?? fail(reply, 404, "ENTITY_NOT_FOUND", "Entity not found");
  });
}
