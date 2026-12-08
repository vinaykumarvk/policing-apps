// Federated sign-off queue (LLD FR-012 §5.4; API-KAV-SIGN-001..003; AUTH-KAV-SIGN-001..003; INT-SIGNOFF-FEDERATION).
//   GET  /api/v1/signoff/queue                          merged PENDING_REVIEW items of kavach + 3 domain apps
//   GET  /api/v1/signoff/queue/:app/:outputId           one item from its owning app
//   POST /api/v1/signoff/queue/:app/:outputId/signoff   kavach → signOffAndApply locally; else forwarded with a per-app
//                                                        delegation token and the owning app's answer relayed unchanged
// kavach SESSION only (a delegation token was already refused by the auth hook), officer roles only, non-empty scope.
// The POST is audited by the kavach audit hook (auditAction signoff.submit) — never twice: the package's own audit call is
// skipped on this path. Rate limit 60/min/user (D-17).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  APP_PATTERN,
  LTREE_PATTERN,
  OFFICER_ROLES,
  OUTPUT_TYPE_PATTERN,
  UUID_PATTERN,
  decodeCursor,
  parseLimit,
  runSignoff,
  signoffError,
  signoffRateLimit,
  signoffRequestSchema,
  toSignoffError,
  type AiOutput,
  type SignOffOptions,
  type SignoffBody,
  type VerifiedPrincipal,
} from "@puda/ai-signoff";
import type { Pool } from "pg";
import { sendError } from "@puda/api-core";
import { principalFromSession } from "../auth/principal";
import type { DelegationStore } from "../auth/delegation-store";
import type { Federation, FederationCtx } from "../signoff/federation";
import { KAVACH_REGISTRY } from "../signoff/registry";
import { END, SOURCE_APPS, compareQueueItems, decodeQueueCursor, encodeQueueCursor, sourceCursorAfter, type SourceApp } from "../signoff/queue-cursor";
import type { TargetApp } from "../signoff/delegation-client";

export interface SignoffQueueDeps {
  kavachPool: Pool;
  federation: Federation;
  delegationStore: DelegationStore;
  options: SignOffOptions;
}

/** The kavach session principal as SU-DELEGATION-TOKEN VerifiedPrincipal (source = session). */
export function verifiedPrincipalOf(req: FastifyRequest): VerifiedPrincipal | null {
  const p = principalFromSession(req.authUser);
  if (!p) return null;
  return { username: p.username, source: "session", scopePaths: p.scopePaths, postings: p.postings, roles: p.roles };
}

const queueQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    app: { type: "string", pattern: APP_PATTERN },
    outputType: { type: "string", pattern: OUTPUT_TYPE_PATTERN },
    nodePath: { type: "string", maxLength: 1000, pattern: LTREE_PATTERN },
    cursor: { type: "string", minLength: 1, maxLength: 2000 },
    limit: { type: "string", pattern: "^[1-9]\\d{0,2}$" },
  },
} as const;

const itemParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["app", "outputId"],
  properties: { app: { type: "string", pattern: APP_PATTERN }, outputId: { type: "string", pattern: UUID_PATTERN } },
} as const;

function within(nodePath: string, scope: readonly string[]): boolean {
  return scope.some((s) => nodePath === s || nodePath.startsWith(s + "."));
}

/** Officer + scope guard (AUTH-KAV-SIGN-*: officers scoped/conditional; analyst, administrator, services → 403). */
function officerOrThrow(req: FastifyRequest): VerifiedPrincipal {
  const p = verifiedPrincipalOf(req);
  if (!p) throw signoffError("AUTHENTICATION_REQUIRED");
  if (/^\s*(svc_|system:)/i.test(p.username) || !p.roles.some((r) => OFFICER_ROLES.includes(r))) throw signoffError("FORBIDDEN");
  if (p.scopePaths.length === 0) throw signoffError("SCOPE_NOT_RESOLVED");
  return p;
}

function ctxOf(req: FastifyRequest, p: VerifiedPrincipal, store: DelegationStore): FederationCtx {
  const sid = req.authUser?.sid;
  return {
    principal: p,
    session: { username: p.username, kavachDelegationToken: sid ? store.get(sid)?.token ?? null : null },
    requestId: String(req.id),
  };
}

function fail(reply: FastifyReply, err: unknown): FastifyReply {
  const e = toSignoffError(err);
  sendError(reply, e.statusCode, e.code, e.message);
  return reply;
}

export async function registerSignoffQueueRoutes(app: FastifyInstance, deps: SignoffQueueDeps): Promise<void> {
  const rateLimit = signoffRateLimit(verifiedPrincipalOf);

  // API-KAV-SIGN-001
  app.get("/api/v1/signoff/queue", { schema: { querystring: queueQuerySchema } }, async (req, reply) => {
    try {
      const p = officerOrThrow(req);
      const q = req.query as { app?: SourceApp; outputType?: string; nodePath?: string; cursor?: string; limit?: string };
      const limit = parseLimit(q.limit);
      if (limit === null) throw signoffError("VALIDATION_ERROR", "limit must be 1..200");
      if (q.nodePath !== undefined && !within(q.nodePath, p.scopePaths)) throw signoffError("OUT_OF_SCOPE");
      const state = decodeQueueCursor(q.cursor);
      // every per-source value is a D-9 cursor (or "!end"); a forged inner cursor is a client error, never forwarded
      for (const v of Object.values(state.s)) if (v !== END) decodeCursor(v as string);
      const sources: SourceApp[] = q.app ? [q.app] : [...SOURCE_APPS];
      const ctx = ctxOf(req, p, deps.delegationStore);
      const fetched = await Promise.all(
        sources
          .filter((a) => state.s[a] !== END)
          .map((a) =>
            deps.federation.listSource(a, ctx, {
              limit,
              cursor: state.s[a] ?? null,
              ...(q.outputType ? { outputType: q.outputType } : {}),
              ...(q.nodePath ? { nodePath: q.nodePath } : {}),
            }),
          ),
      );
      const merged: AiOutput[] = [];
      for (const r of fetched) if (r.ok) merged.push(...r.items);
      merged.sort(compareQueueItems);
      const page = merged.slice(0, limit);
      const next: Partial<Record<SourceApp, string>> = { ...state.s };
      for (const r of fetched) {
        if (!r.ok) continue; // unavailable → previous value unchanged (nothing skipped when it recovers)
        const consumed = page.filter((it) => it.app === r.app);
        if (consumed.length === r.items.length) next[r.app] = r.nextCursor ?? END;
        else if (consumed.length > 0) next[r.app] = sourceCursorAfter(consumed[consumed.length - 1]);
      }
      const allEnd = sources.every((a) => next[a] === END);
      const errors = new Map(fetched.filter((r) => !r.ok).map((r) => [r.app, (r as { error: string }).error]));
      return reply.code(200).send({
        items: page,
        nextCursor: allEnd ? null : encodeQueueCursor({ v: 1, s: Object.fromEntries(sources.filter((a) => next[a] !== undefined).map((a) => [a, next[a] as string])) }),
        sources: sources.map((a) => ({
          app: a,
          available: !errors.has(a),
          error: errors.get(a) ?? null,
          nextCursor: next[a] === END ? null : next[a] ?? null,
        })),
      });
    } catch (err) {
      return fail(reply, err);
    }
  });

  // API-KAV-SIGN-002
  app.get("/api/v1/signoff/queue/:app/:outputId", { schema: { params: itemParamsSchema } }, async (req, reply) => {
    try {
      const p = officerOrThrow(req);
      const { app: a, outputId } = req.params as { app: SourceApp; outputId: string };
      const ctx = ctxOf(req, p, deps.delegationStore);
      if (a === "kavach") {
        const item = await deps.federation.getKavachItem(ctx, outputId.toLowerCase());
        if (!item) throw signoffError("NOT_FOUND");
        return reply.code(200).send(item);
      }
      const r = await deps.federation.getSourceItem(a as TargetApp, ctx, outputId.toLowerCase());
      return reply.code(r.status).send(r.body);
    } catch (err) {
      return fail(reply, err);
    }
  });

  // API-KAV-SIGN-003
  app.post(
    "/api/v1/signoff/queue/:app/:outputId/signoff",
    { schema: { params: itemParamsSchema, body: signoffRequestSchema }, config: { auditAction: "signoff.submit", rateLimit } },
    async (req, reply) => {
      const { app: a, outputId: rawId } = req.params as { app: SourceApp; outputId: string };
      const outputId = rawId.toLowerCase();
      const body = req.body as SignoffBody;
      req.auditDetail = { app: a, outputId, decision: body.decision };
      try {
        const p = officerOrThrow(req);
        if (a === "kavach") {
          const o = await runSignoff(
            { app: "kavach", pool: deps.kavachPool, legacyStateRegistry: KAVACH_REGISTRY, audit: async () => undefined, options: deps.options },
            p,
            { outputId },
            body,
            String(req.id),
            { skipAudit: true, log: req.log },
          );
          req.auditDetail = { ...req.auditDetail, status: o.outputStatus ?? null, ...(o.errorCode ? { errorCode: o.errorCode } : {}), ...(o.signoffId ? { signoffId: o.signoffId } : {}) };
          if (o.headers) for (const [k, v] of Object.entries(o.headers)) reply.header(k, v);
          return reply.code(o.statusCode).send(o.body);
        }
        const forwarded: SignoffBody = { decision: body.decision, basis: body.basis, ...(body.modifiedPayload !== undefined ? { modifiedPayload: body.modifiedPayload } : {}) };
        const r = await deps.federation.forwardSignoff(a as TargetApp, ctxOf(req, p, deps.delegationStore), outputId, forwarded);
        const rb = r.body as { error?: string; outputStatus?: string; signoff?: { signoffId?: string } };
        req.auditDetail = {
          ...req.auditDetail,
          status: rb?.outputStatus ?? null,
          ...(typeof rb?.error === "string" ? { errorCode: rb.error } : {}),
          ...(rb?.signoff?.signoffId ? { signoffId: rb.signoff.signoffId } : {}),
        };
        if (r.headers) for (const [k, v] of Object.entries(r.headers)) reply.header(k, v);
        return reply.code(r.status).send(r.body);
      } catch (err) {
        const e = toSignoffError(err);
        req.auditDetail = { ...req.auditDetail, errorCode: e.code };
        return fail(reply, e);
      }
    },
  );
}
