/**
 * Route factory (LLD FR-012 §4.10, §4.11, §7; API-SIGN-001..006; auth-matrix AUTH-SIGN-001..006). Mounted by kavach-api
 * (P11) and by dopams/forensic/social-media (P12). The routes carry NO `auditAction` config: the factory audits every
 * sign-off attempt and type change itself through deps.audit (D-14), so kavach's audit hook never double-writes.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { signoffError, SignoffError, toSignoffError } from "./errors";
import { assertRegistryComplete } from "./registry";
import { get, isLtree, list } from "./query";
import { assertHumanPrincipal, signOffAndApply } from "./signoff";
import { listTypes, updateType } from "./types-admin";
import type { AppId } from "./migrations";
import type { Decision, LegacyStateRegistry, OutputStatus, SignOffOptions, SignoffAuditEntry, VerifiedPrincipal } from "./types";
import {
  listQuerySchema,
  outputIdParamsSchema,
  parseLimit,
  signoffRequestSchema,
  subjectParamsSchema,
  typeParamsSchema,
  typePatchSchema,
} from "./schemas";

export const OFFICER_ROLES: readonly string[] = ["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sp", "sdpo", "acp", "ci", "sho"];
export const ANALYST_ROLE = "analyst";
export const PLATFORM_ADMIN_ROLE = "platform_administrator";
export const SIGNOFF_RATE_LIMIT = { max: 60, timeWindow: "1 minute" } as const;

export interface AiSignoffRouteDeps {
  app: AppId;
  pool: Pool;
  legacyStateRegistry: LegacyStateRegistry;
  audit: (e: SignoffAuditEntry) => Promise<void>;
  options?: SignOffOptions;
  principalOf: (req: FastifyRequest) => VerifiedPrincipal | null;
  /**
   * Startup registry check against the database (LLD §4.9; default true — the error propagates so the process exits 1).
   * kavach-api passes false and runs the same check in index.ts before listen, so the app factory needs no database.
   */
  checkRegistryAtStartup?: boolean;
}

export interface SignoffBody {
  decision: Decision;
  basis: string;
  modifiedPayload?: object;
}

export interface SignoffOutcome {
  statusCode: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
  /** set on success */
  outputType?: string;
  outputStatus?: OutputStatus;
  signoffId?: string;
  errorCode?: string;
}

function isServicePrincipal(p: VerifiedPrincipal): boolean {
  return /^\s*(svc_|system:)/i.test(p.username);
}

function hasAny(roles: readonly string[], wanted: readonly string[]): boolean {
  return roles.some((r) => wanted.includes(r));
}

function errorBody(e: SignoffError): Record<string, unknown> {
  // security review S8: a 5xx never carries a developer message (WRITE_FAILED keeps its user-facing text)
  const message = e.statusCode >= 500 && e.code !== "AI_SIGNOFF_WRITE_FAILED" ? "An unexpected error occurred" : e.message;
  return { error: e.code, message, statusCode: e.statusCode, ...(e.details && e.statusCode < 500 ? { details: e.details } : {}) };
}

function send(reply: FastifyReply, o: SignoffOutcome): FastifyReply {
  if (o.headers) for (const [k, v] of Object.entries(o.headers)) reply.header(k, v);
  return reply.code(o.statusCode).send(o.body);
}

function sendErr(reply: FastifyReply, e: SignoffError): FastifyReply {
  return send(reply, failure(e));
}

function failure(e: SignoffError): SignoffOutcome {
  return {
    statusCode: e.statusCode,
    body: errorBody(e),
    ...(e.code === "AI_SIGNOFF_WRITE_FAILED" ? { headers: { "Retry-After": "5" } } : {}),
    errorCode: e.code,
  };
}

/** §4.11: request id for audit — kavach-api's X-Request-Id for delegated calls (traceable to the officer's request). */
export function auditRequestId(req: FastifyRequest, principal: VerifiedPrincipal): string {
  const hdr = req.headers["x-request-id"];
  const v = Array.isArray(hdr) ? hdr[0] : hdr;
  if (principal.source === "delegation" && typeof v === "string" && v.length > 0) return v.slice(0, 100);
  return String(req.id);
}

/** Analysts (no posting with a rank) see only their own requests (AUTH-SIGN-001 analyst: own). */
function hasRankedPosting(p: VerifiedPrincipal): boolean {
  return (p.postings ?? []).some((x) => x && x.rank != null && x.rank_level != null);
}

/** Read access (SR-NODE-DESC): officers scoped, analysts own, delegated officers (domain apps), never admin/services. */
function readerOrThrow(p: VerifiedPrincipal | null): VerifiedPrincipal {
  if (!p) throw signoffError("AUTHENTICATION_REQUIRED");
  if (isServicePrincipal(p)) throw signoffError("FORBIDDEN");
  if (p.source !== "delegation" && !hasAny(p.roles, [...OFFICER_ROLES, ANALYST_ROLE])) throw signoffError("FORBIDDEN");
  if (!p.scopePaths || p.scopePaths.length === 0) throw signoffError("SCOPE_NOT_RESOLVED");
  return p;
}

/** Sign access (SR-SIGNER): officers and delegated officers; analysts, administrators and services are refused. */
function signerOrThrow(p: VerifiedPrincipal | null): VerifiedPrincipal {
  if (!p) throw signoffError("AUTHENTICATION_REQUIRED");
  assertHumanPrincipal(p);
  if (p.source !== "delegation" && !hasAny(p.roles, OFFICER_ROLES)) throw signoffError("FORBIDDEN");
  return p;
}

function withinScope(nodePath: string, scope: readonly string[]): boolean {
  return scope.some((s) => nodePath === s || nodePath.startsWith(s + "."));
}

/**
 * Security repair P12-R3 (extends security review S-08 to the sign-off path): an audit write failure after a committed
 * (or refused) sign-off is never silent — structured error log with the metric name `audit_write_failed_total`
 * (request logger when there is one, stderr otherwise). The HTTP outcome is unchanged (the sign-off already committed).
 */
export function logAuditFailure(app: string, action: string, err: unknown, log?: { error: (o: object, msg?: string) => void } | null): void {
  const rec = { level: "error", app, action, metric: "audit_write_failed_total", error: (err as Error)?.message ?? String(err) };
  if (log) log.error(rec, "audit write failed");
  else console.error(JSON.stringify(rec));
}

/**
 * §4.11 steps 3–6 for one sign-off (API-SIGN-003 by outputId / API-SIGN-006 by subjectRef). Used by the package route
 * and by kavach-api's queue route for app = kavach (which passes skipAudit: its audit hook writes the record).
 */
export async function runSignoff(
  deps: Pick<AiSignoffRouteDeps, "app" | "pool" | "legacyStateRegistry" | "audit" | "options">,
  principal: VerifiedPrincipal,
  target: { outputId: string } | { subjectRef: string },
  body: SignoffBody,
  requestId: string,
  opts: {
    skipAudit?: boolean;
    log?: FastifyRequest["log"];
    /** handler-specific data for LegacyStateHandler.apply (e.g. a workflow transitionId) — legacy wrappers only */
    extra?: Record<string, unknown>;
    /**
     * FR-012-legacy §5 wrappers: the caller already authorised the legacy route (existing role guard + the row was
     * looked up in its own scope), so jurisdiction and rank are judged by the gate and reported as 403
     * AI_SIGNOFF_OUT_OF_SCOPE / AI_SIGNOFF_RANK (§10) instead of the generic subject route's 404.
     */
    legacy?: boolean;
  } = {},
): Promise<SignoffOutcome> {
  let outcome: SignoffOutcome;
  let outputType: string | null = null;
  const resource = "outputId" in target ? `ai_output:${target.outputId}` : `ai_output:${target.subjectRef}`;
  let resolvedResource = resource;
  const client = await deps.pool.connect().catch((err: unknown) => {
    throw toSignoffError(err);
  });
  try {
    if ("outputId" in target) {
      // out-of-scope output is invisible: 404 (SR-NODE-DESC single resource)
      const visible = await get(client, target.outputId, principal.scopePaths);
      if (!visible) throw signoffError("NOT_FOUND");
      outputType = visible.outputType;
    } else {
      const r = await client.query(
        `SELECT output_id, output_type, node_path::text AS node_path FROM ai_output
          WHERE subject_ref = $1 AND status = 'PENDING_REVIEW' ORDER BY created_at DESC LIMIT 1`,
        [target.subjectRef],
      );
      if (r.rows[0]) {
        if (!opts.legacy && !withinScope(r.rows[0].node_path, principal.scopePaths)) throw signoffError("NOT_FOUND");
        outputType = r.rows[0].output_type;
      }
    }
    const result = await signOffAndApply(
      client,
      deps.legacyStateRegistry,
      {
        ...target,
        principal,
        decision: body.decision,
        basis: body.basis,
        ...(body.modifiedPayload !== undefined ? { modifiedPayload: body.modifiedPayload } : {}),
        ...(opts.extra !== undefined ? { extra: opts.extra } : {}),
        requestId,
      },
      deps.options,
    );
    outputType = result.outputType;
    resolvedResource = `ai_output:${result.outputId}`;
    outcome = {
      statusCode: "outputId" in target ? 201 : 200,
      body:
        "outputId" in target
          ? { signoff: result.signoff, outputStatus: result.outputStatus }
          : { outputId: result.outputId, signoff: result.signoff, outputStatus: result.outputStatus, legacyState: result.legacyState ?? {} },
      outputType: result.outputType,
      outputStatus: result.outputStatus,
      signoffId: result.signoffId,
    };
    opts.log?.info({ app: deps.app, outputId: result.outputId, decision: body.decision, principalSource: principal.source, jti: principal.jti ?? null, metric: "signoff_submitted_total" }, "sign-off recorded");
  } catch (err) {
    let e = toSignoffError(err);
    // security review S3 (SR-NODE-DESC): on the subject path a subject outside the caller's jurisdiction is invisible
    // (404), exactly like an unknown subject — never a 403 that reveals it exists
    if (!opts.legacy && !("outputId" in target) && e.code === "AI_SIGNOFF_OUT_OF_SCOPE") e = signoffError("NOT_FOUND");
    if (e.statusCode >= 500) opts.log?.error({ app: deps.app, code: e.code, cause: (e as { cause?: { code?: string } }).cause?.code ?? null }, "sign-off failed");
    else opts.log?.info({ app: deps.app, code: e.code, principalSource: principal.source, metric: "signoff_refused_total" }, "sign-off refused");
    outcome = failure(e);
  } finally {
    client.release();
  }
  if (!opts.skipAudit) {
    await deps
      .audit({
        actorUserId: principal.username,
        action: "signoff.submit",
        resource: resolvedResource,
        scopePaths: principal.scopePaths,
        outcome: outcome.statusCode < 300 ? "ALLOWED" : outcome.statusCode >= 500 ? "ERROR" : "DENIED",
        requestId,
        detail: {
          app: deps.app,
          outputType,
          decision: body.decision,
          signoffId: outcome.signoffId ?? null,
          outputStatus: outcome.outputStatus ?? null,
          principalSource: principal.source,
          delegationJti: principal.jti ?? null,
          ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        },
      })
      .catch((err: unknown) => logAuditFailure(deps.app, "signoff.submit", err, opts.log));
  }
  return outcome;
}

/** Marker on the sign-off limiter config: the app's shared (database) rate-limit store counts it across replicas. */
export const SIGNOFF_SHARED_STORE_FLAG = "sharedStore" as const;

/** true for limiter params that carry the sign-off marker (createPgRateLimitStore `shared` selector, AM-PPB002). */
export function isSignoffLimiter(params: Record<string, unknown>): boolean {
  return params[SIGNOFF_SHARED_STORE_FLAG] === true;
}

/**
 * Fastify route config for every sign-off POST (D-17): 60 / min / user → 429 RATE_LIMITED. PPB-002 / P11 S4: marked
 * `sharedStore`, so an app whose rate-limit store is createPgRateLimitStore({ shared: isSignoffLimiter }) counts it in
 * its own database across replicas (ai-signoff migration 004).
 */
export function signoffRateLimit(principalOf: (req: FastifyRequest) => { username: string } | null) {
  return {
    ...SIGNOFF_RATE_LIMIT,
    [SIGNOFF_SHARED_STORE_FLAG]: true,
    keyGenerator: (req: FastifyRequest) => `signoff:${principalOf(req)?.username ?? `ip:${req.ip}`}`,
    errorResponseBuilder: () => {
      const e = new Error("Too many sign-off requests; try again in a minute") as Error & { statusCode: number; code: string };
      e.statusCode = 429;
      e.code = "RATE_LIMITED";
      return e;
    },
  };
}

export async function registerAiSignoffRoutes(app: FastifyInstance, deps: AiSignoffRouteDeps): Promise<void> {
  if (deps.app === "kavach") {
    // pure part of the check: every kavach registry value is 'NO_LEGACY_STATE' (D-16)
    const bad = Object.entries(deps.legacyStateRegistry).filter(([, v]) => v !== "NO_LEGACY_STATE").map(([k]) => k);
    if (bad.length > 0) throw new Error(`AI_SIGNOFF_REGISTRY_INCOMPLETE: ${bad.sort().join(", ")}`);
  }
  if (deps.checkRegistryAtStartup !== false) await assertRegistryComplete(deps.legacyStateRegistry, deps.app, deps.pool);
  const rateLimit = signoffRateLimit(deps.principalOf);

  // API-SIGN-001
  app.get("/api/v1/ai-outputs", { schema: { querystring: listQuerySchema } }, async (req, reply) => {
    try {
      const p = readerOrThrow(deps.principalOf(req));
      const q = req.query as Record<string, string | undefined>;
      const limit = parseLimit(q.limit);
      if (limit === null) throw signoffError("VALIDATION_ERROR", "limit must be 1..200");
      if (q.nodePath !== undefined && (!isLtree(q.nodePath) || !withinScope(q.nodePath, p.scopePaths))) throw signoffError("OUT_OF_SCOPE");
      let createdAfter: string | undefined;
      if (q.createdAfter !== undefined) {
        if (Number.isNaN(Date.parse(q.createdAfter))) throw signoffError("VALIDATION_ERROR", "createdAfter must be a date-time");
        createdAfter = new Date(q.createdAfter).toISOString();
      }
      const client = await deps.pool.connect();
      try {
        const out = await list(client, {
          scopePaths: p.scopePaths,
          ...(hasRankedPosting(p) ? {} : { ownOnlyUser: p.username }),
          ...(q.status ? { status: q.status as OutputStatus } : {}),
          ...(q.outputType ? { outputType: q.outputType } : {}),
          ...(q.nodePath ? { nodePath: q.nodePath } : {}),
          ...(createdAfter ? { createdAfter } : {}),
          limit,
          ...(q.cursor ? { cursor: q.cursor } : {}),
        });
        return reply.code(200).send({ app: deps.app, items: out.items, nextCursor: out.nextCursor });
      } finally {
        client.release();
      }
    } catch (err) {
      return sendErr(reply, toSignoffError(err));
    }
  });

  // API-SIGN-002
  app.get("/api/v1/ai-outputs/:outputId", { schema: { params: outputIdParamsSchema } }, async (req, reply) => {
    try {
      const p = readerOrThrow(deps.principalOf(req));
      const { outputId } = req.params as { outputId: string };
      const client = await deps.pool.connect();
      try {
        const out = await get(client, outputId.toLowerCase(), p.scopePaths, hasRankedPosting(p) ? undefined : p.username);
        if (!out) throw signoffError("NOT_FOUND");
        return reply.code(200).send(out);
      } finally {
        client.release();
      }
    } catch (err) {
      return sendErr(reply, toSignoffError(err));
    }
  });

  // API-SIGN-003
  app.post(
    "/api/v1/ai-outputs/:outputId/signoff",
    { schema: { params: outputIdParamsSchema, body: signoffRequestSchema }, config: { rateLimit } },
    async (req, reply) => {
      let p: VerifiedPrincipal;
      try {
        p = signerOrThrow(deps.principalOf(req));
      } catch (err) {
        const e = toSignoffError(err);
        const anyP = deps.principalOf(req);
        if (anyP) {
          await deps
            .audit({
              actorUserId: anyP.username,
              action: "signoff.submit",
              resource: `ai_output:${(req.params as { outputId: string }).outputId}`,
              scopePaths: anyP.scopePaths ?? [],
              outcome: "DENIED",
              requestId: auditRequestId(req, anyP),
              detail: { app: deps.app, principalSource: anyP.source, delegationJti: anyP.jti ?? null, errorCode: e.code },
            })
            .catch((err: unknown) => logAuditFailure(deps.app, "signoff.submit", err, req.log));
        }
        return sendErr(reply, e);
      }
      const { outputId } = req.params as { outputId: string };
      const outcome = await runSignoff(deps, p, { outputId: outputId.toLowerCase() }, req.body as SignoffBody, auditRequestId(req, p), { log: req.log });
      return send(reply, outcome);
    },
  );

  // API-SIGN-006 (domain apps only — kavach outputs have no legacy subject)
  if (deps.app !== "kavach") {
    app.post(
      "/api/v1/ai-outputs/subjects/:subjectRef/signoff",
      { schema: { params: subjectParamsSchema, body: signoffRequestSchema }, config: { rateLimit } },
      async (req, reply) => {
        let p: VerifiedPrincipal;
        try {
          p = signerOrThrow(deps.principalOf(req));
        } catch (err) {
          return sendErr(reply, toSignoffError(err));
        }
        const subjectRef = decodeURIComponent((req.params as { subjectRef: string }).subjectRef);
        if (!/^[a-z_]+:[0-9a-fA-F-]{36}$/.test(subjectRef)) return sendErr(reply, signoffError("VALIDATION_ERROR", "subjectRef is invalid"));
        const outcome = await runSignoff(deps, p, { subjectRef }, req.body as SignoffBody, auditRequestId(req, p), { log: req.log });
        return send(reply, outcome);
      },
    );
  }

  // API-SIGN-004
  app.get("/api/v1/ai-output-types", async (req, reply) => {
    const p = deps.principalOf(req);
    if (!p) return sendErr(reply, signoffError("AUTHENTICATION_REQUIRED"));
    if (p.source === "delegation" || isServicePrincipal(p)) return sendErr(reply, signoffError("FORBIDDEN"));
    const items = await listTypes(deps.pool);
    return reply.code(200).send({ items });
  });

  // API-SIGN-005 (§7)
  app.patch("/api/v1/ai-output-types/:outputType", { schema: { params: typeParamsSchema, body: typePatchSchema } }, async (req, reply) => {
    const p = deps.principalOf(req);
    if (!p) return sendErr(reply, signoffError("AUTHENTICATION_REQUIRED"));
    const { outputType } = req.params as { outputType: string };
    const body = req.body as { informational?: boolean; adverseCapable?: boolean; minRankLevel?: number; reason?: string };
    const auditBase = {
      actorUserId: p.username,
      action: "ai_output_type.update" as const,
      resource: `ai_output_type:${outputType}`,
      scopePaths: p.scopePaths ?? [],
      requestId: String(req.id),
    };
    if (p.source !== "session" || isServicePrincipal(p) || !p.roles.includes(PLATFORM_ADMIN_ROLE)) {
      await deps.audit({ ...auditBase, outcome: "DENIED", detail: { errorCode: "FORBIDDEN", reason: body?.reason ?? null } }).catch((err: unknown) => logAuditFailure(deps.app, "ai_output_type.update", err, req.log));
      return sendErr(reply, signoffError("FORBIDDEN"));
    }
    const client = await deps.pool.connect();
    try {
      const patch = {
        ...(body.informational !== undefined ? { informational: body.informational } : {}),
        ...(body.adverseCapable !== undefined ? { adverseCapable: body.adverseCapable } : {}),
        ...(body.minRankLevel !== undefined ? { minRankLevel: body.minRankLevel } : {}),
      };
      if (Object.keys(patch).length === 0) throw signoffError("VALIDATION_ERROR", "nothing to change");
      const { before, after } = await updateType(client, { userId: p.username }, outputType, patch);
      await deps.audit({ ...auditBase, outcome: "ALLOWED", detail: { before, after, reason: body.reason ?? null } }).catch((err: unknown) => logAuditFailure(deps.app, "ai_output_type.update", err, req.log));
      return reply.code(200).send(after);
    } catch (err) {
      const e = toSignoffError(err);
      await deps
        .audit({ ...auditBase, outcome: e.statusCode >= 500 ? "ERROR" : "DENIED", detail: { errorCode: e.code, reason: body?.reason ?? null } })
        .catch((err: unknown) => logAuditFailure(deps.app, "ai_output_type.update", err, req.log));
      return sendErr(reply, e);
    } finally {
      client.release();
    }
  });
}
