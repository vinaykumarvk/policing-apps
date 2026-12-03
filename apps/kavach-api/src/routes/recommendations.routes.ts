// Recommendation routes (LLD FR-014 §5; API-KAV-REC-001..004; AUTH-KAV-REC-001..004; SR-RECO-DISTRICT, SR-RECO-SHO,
// SR-NODE-DESC; requirements v1.9 §9.1 R-04).
//  - create: only a district crime analyst (role analyst, a posting at a DISTRICT node covering districtPath; D-17).
//    SP/CP and above never request — they sign (rank ≥ 4) — and SDPO/ACP/CI/SHO do not request (AT-FR014-10): 403
//    FORBIDDEN. The worker scheduler creates without this endpoint (§5.1a).
//  - list / get: dgp … sho and analyst (D-13 full / station view; analyst: own requests).
//  - issue: dgp … sp with the district in scope (SR-RECO-DISTRICT); no request body is read (AT-FR012-22).
// Audited: recommendation.create, recommendation.issue (TS-AUDIT-01), denials included.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { sendApiError } from "@puda/api-core";
import { isWithinScope } from "@policing-platform/authz";
import { KavachHttpError } from "../auth/principal";
import { AnalyticsError, type AnalyticsClient } from "../analytics/client";
import { levelOf } from "../geo/area";
import { decodeCursor, encodeCursor, isIsoInstant, isUuid } from "../geo/cursor";
import { isIsoDate } from "../geo/time";
import { ANALYST_ROLE, ISSUE_ROLES, MAX_TOP_N, READ_ROLES } from "../recommendations/constants";
import { createPlan } from "../recommendations/create";
import { issuePlan } from "../recommendations/issue";
import { RecoHttpError } from "../recommendations/payload";
import { getRecommendation, listRecommendations, viewerOf } from "../recommendations/read";
import { SHIFTS, type Shift } from "../recommendations/shift";
import { S, intParam, roleGuard, scoped } from "./fr011-common";

export interface RecommendationRouteDeps {
  pool: Pool;
  analytics: () => AnalyticsClient | null;
  now: () => Date;
}

const OFFICER_ROLES: ReadonlySet<string> = new Set<string>(READ_ROLES.filter((r) => r !== ANALYST_ROLE));
const STATUSES =["PENDING_SIGNOFF", "SIGNED", "REJECTED", "EXPIRED", "ISSUED"] as const;
const createSchema = {
  type: "object",
  additionalProperties: false,
  required: ["districtPath", "shiftDate", "shift"],
  properties: {
    districtPath: S.nodePath,
    shiftDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    shift: { type: "string", enum: [...SHIFTS] },
    topN: { type: "integer", minimum: 1, maximum: MAX_TOP_N },
  },
} as const;
const idParams = { type: "object", additionalProperties: false, required: ["recommendationId"], properties: { recommendationId: { type: "string", maxLength: 64 } } } as const;


function installRecoErrorHandler(scope: FastifyInstance): void {
  scope.setErrorHandler((error, request, reply) => {
    const requestId = String(request.id);
    if (error instanceof RecoHttpError) {
      request.auditDetail = { ...(request.auditDetail ?? {}), code: error.code, ...(error.extra.reason ? { reason: error.extra.reason } : {}) };
      return sendApiError(reply, error.statusCode, error.code, error.message, { requestId, ...error.extra });
    }
    if (error instanceof KavachHttpError) {
      request.auditDetail = { ...(request.auditDetail ?? {}), code: error.code };
      return sendApiError(reply, error.statusCode, error.code, error.message, { requestId });
    }
    if (error instanceof AnalyticsError) {
      return sendApiError(reply, 503, "ANALYTICS_UNAVAILABLE", "Analytics is unavailable", { requestId, reason: error.reason ?? "UPSTREAM_DOWN", retryAfterS: 30 });
    }
    const e = error as { validation?: unknown; statusCode?: number; code?: string };
    if (e.validation || e.code === "FST_ERR_VALIDATION") return sendApiError(reply, 400, "VALIDATION_ERROR", (error as Error).message, { requestId });
    if (e.statusCode === 429) throw error;
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500 && e.code?.startsWith("FST_")) {
      return sendApiError(reply, 400, "VALIDATION_ERROR", "Bad request", { requestId });
    }
    const sig = error as { name?: string; code?: string; statusCode?: number };
    if (sig.name === "SignoffError" && typeof sig.code === "string" && typeof sig.statusCode === "number" && sig.statusCode < 500) {
      return sendApiError(reply, sig.statusCode, sig.code, (error as Error).message, { requestId });
    }
    request.log.error({ err: { name: (error as Error).name, code: e.code } }, "recommendation route failed");
    return sendApiError(reply, 500, "INTERNAL_ERROR", "Unexpected error", { requestId });
  });
}

/** D-17: a DISTRICT-level posting of the analyst that covers the district. */
async function hasDistrictPosting(pool: Pool, postings: ReadonlyArray<{ path: string }>, districtPath: string): Promise<boolean> {
  for (const p of postings) {
    if (!isWithinScope(districtPath, [p.path])) continue;
    try {
      if ((await levelOf(pool, p.path)) === "DISTRICT") return true;
    } catch {
      // unknown node: not a district posting
    }
  }
  return false;
}

export async function registerRecommendationRoutes(app: FastifyInstance, deps: RecommendationRouteDeps): Promise<void> {
  await app.register(async (scope) => {
    installRecoErrorHandler(scope);

    // API-KAV-REC-001 (audited recommendation.create)
    scope.post(
      "/api/v1/recommendations",
      { preValidation: roleGuard([ANALYST_ROLE]), config: { auditAction: "recommendation.create" }, schema: { body: createSchema } },
      async (req: FastifyRequest, reply: FastifyReply) => {
        const b = req.body as { districtPath: string; shiftDate: string; shift: Shift; topN?: number };
        req.auditDetail = { districtPath: b.districtPath, shiftDate: b.shiftDate, shift: b.shift };
        const { principal, scope: sc } = scoped(req);
        // step 0 (D-17, R-04): a district crime analyst only; SP/CP and above sign, they never request
        // (an account that also holds any officer role — sign-off ranks or below-district ranks — never requests, D-17)
        if (!principal.roles.includes(ANALYST_ROLE) || principal.roles.some((r) => OFFICER_ROLES.has(r)) || principal.isPlatformAdmin) {
          throw new KavachHttpError(403, "FORBIDDEN", "Patrol plans are requested by the district crime analyst or the scheduler");
        }
        if (!isIsoDate(b.shiftDate)) throw new KavachHttpError(400, "VALIDATION_ERROR", "shiftDate must be a calendar date");
        // step 2: a DISTRICT node inside the caller's scope (SR-RECO-DISTRICT)
        if ((await levelOf(deps.pool, b.districtPath)) !== "DISTRICT") throw new KavachHttpError(400, "VALIDATION_ERROR", "districtPath must be a district");
        if (!isWithinScope(b.districtPath, sc)) throw new KavachHttpError(403, "OUT_OF_SCOPE", "Requested area is outside your jurisdiction");
        if (!(await hasDistrictPosting(deps.pool, principal.postings, b.districtPath))) {
          throw new KavachHttpError(403, "FORBIDDEN", "Patrol plans are requested by a crime analyst posted at the district");
        }
        const created = await createPlan(
          { districtPath: b.districtPath, shiftDate: b.shiftDate, shift: b.shift, topN: b.topN },
          {
            pool: deps.pool,
            analytics: deps.analytics(),
            now: deps.now(),
            requestedBy: principal.username,
            caller: { kind: "officer", userId: principal.username, scopePaths: sc },
            log: req.log,
          },
        );
        req.auditDetail = { recommendationId: created.recommendationId, outputId: created.outputId, districtPath: b.districtPath, shiftDate: b.shiftDate, shift: b.shift, areas: created.areas };
        const body = await getRecommendation(deps.pool, viewerOf(principal, sc), created.recommendationId);
        return reply.code(201).send(body);
      },
    );

    // API-KAV-REC-002
    scope.get(
      "/api/v1/recommendations",
      {
        preValidation: roleGuard(READ_ROLES),
        schema: {
          querystring: {
            type: "object",
            additionalProperties: false,
            properties: { districtPath: S.nodePath, shiftDate: S.date, shift: { type: "string", enum: [...SHIFTS] }, status: { type: "string", enum: [...STATUSES] }, limit: S.int, cursor: S.cursor },
          },
        },
      },
      async (req: FastifyRequest) => {
        const { principal, scope: sc } = scoped(req);
        const q = req.query as { districtPath?: string; shiftDate?: string; shift?: string; status?: string; limit?: string; cursor?: string };
        if (q.shiftDate !== undefined && !isIsoDate(q.shiftDate)) throw new KavachHttpError(400, "VALIDATION_ERROR", "shiftDate must be a calendar date");
        // §5.3: the district filter must be in scope, or contain some scope path (an SHO filters by its own district)
        if (q.districtPath !== undefined && !isWithinScope(q.districtPath, sc) && !sc.some((s) => isWithinScope(s, [q.districtPath as string]))) {
          throw new KavachHttpError(403, "OUT_OF_SCOPE", "Requested area is outside your jurisdiction");
        }
        const limit = intParam(q.limit, "limit", 50, 1, 200);
        const cursor = q.cursor ? (decodeCursor(q.cursor, { t: isIsoInstant, i: isUuid }) as { t: string; i: string }) : null;
        const page = await listRecommendations(deps.pool, viewerOf(principal, sc), {
          districtPath: q.districtPath ?? null,
          shiftDate: q.shiftDate ?? null,
          shift: q.shift ?? null,
          status: q.status ?? null,
          cursor,
          limit,
        });
        return { items: page.items, nextCursor: page.next ? encodeCursor(page.next) : null };
      },
    );

    // API-KAV-REC-003
    scope.get("/api/v1/recommendations/:recommendationId", { preValidation: roleGuard(READ_ROLES), schema: { params: idParams } }, async (req: FastifyRequest) => {
      const { principal, scope: sc } = scoped(req);
      const id = (req.params as { recommendationId: string }).recommendationId;
      const body = isUuid(id) ? await getRecommendation(deps.pool, viewerOf(principal, sc), id.toLowerCase()) : null;
      if (!body) throw new KavachHttpError(404, "NOT_FOUND", "Recommendation not found");
      return body;
    });

    // API-KAV-REC-004 (audited recommendation.issue); the route declares and reads no body
    scope.post(
      "/api/v1/recommendations/:recommendationId/issue",
      { preValidation: roleGuard(ISSUE_ROLES), config: { auditAction: "recommendation.issue" }, schema: { params: idParams } },
      async (req: FastifyRequest, reply: FastifyReply) => {
        const { principal, scope: sc } = scoped(req);
        const id = (req.params as { recommendationId: string }).recommendationId;
        req.auditDetail = { recommendationId: id };
        if (!isUuid(id)) throw new KavachHttpError(404, "NOT_FOUND", "Recommendation not found");
        const done = await issuePlan(deps.pool, id.toLowerCase(), sc, principal.username, deps.now());
        req.auditDetail = { recommendationId: done.recommendationId, outputId: done.outputId, signoffId: done.signoffId, stations: done.stations };
        const body = await getRecommendation(deps.pool, viewerOf(principal, sc), done.recommendationId);
        return reply.code(201).send(body);
      },
    );
  });
}
