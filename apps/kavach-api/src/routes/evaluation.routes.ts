// Evaluation routes (LLD FR-013 §6.1, §6.2, §7.3; contracts API-KAV-EVAL-001..006; auth-matrix AUTH-KAV-EVAL-001..006).
// Order: session or svc_ci CI token (onRequest, auth/session.ts + evaluation/ci-principal.ts) → role per the matrix
// (preValidation, so a forbidden role gets 403 before any body validation) → strict schema → handler. Start and
// cancel are audited (evaluation.run / evaluation.cancel via SU-AUDIT-WRITER, denials included) and carry the createApp
// mutation rate limit (30/min). Scope rule SR-NONE / SR-ADMIN: no CCTNS data is returned.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { sendApiError } from "@puda/api-core";
import { principalFromSession } from "../auth/principal";
import { analyticsClientFromEnv, type AnalyticsClient } from "../analytics/client";
import { SVC_CI } from "../evaluation/ci-principal";
import {
  EvaluationError, MODEL_STATUSES, MODEL_TYPES, RUN_STATUSES, cancelRun, getRun, getRunReport, listModelVersions, listRuns, startRun,
} from "../evaluation/evaluation-service";
import { renderHtml, renderPdf, type UatReport } from "../evaluation/report-render";

const OFFICER_ROLES = ["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sp", "sdpo", "acp", "ci", "sho"];
const ADMIN = "platform_administrator";
/** AUTH-KAV-EVAL-001/-004/-005 (svc_ci allowed), AUTH-KAV-EVAL-002 (svc_ci denied), -003 (admin + svc_ci), -006 (admin). */
const READ_ROLES = [...OFFICER_ROLES, "analyst", ADMIN];
const ROLES = {
  listModels: [...READ_ROLES, SVC_CI],
  listRuns: READ_ROLES,
  getRun: [...READ_ROLES, SVC_CI],
  report: [...READ_ROLES, SVC_CI],
  start: [ADMIN, SVC_CI],
  cancel: [ADMIN],
};

const UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const uuid = { type: "string", pattern: UUID_PATTERN };
const runParams = { type: "object", required: ["evalRunId"], properties: { evalRunId: uuid } };

export interface EvaluationRouteDeps {
  kavachPool: Pool;
  /** AN-006 client (default: ANALYTICS_URL + ANALYTICS_SERVICE_TOKEN; null → 503 ANALYTICS_UNAVAILABLE) */
  analytics?: () => AnalyticsClient | null;
}

function guard(roles: string[]) {
  return async (request: FastifyRequest) => {
    const p = principalFromSession(request.authUser);
    if (!p) throw new EvaluationError(401, "AUTHENTICATION_REQUIRED", "Missing authentication");
    if (!p.roles.some((r) => roles.includes(r))) {
      request.auditDetail = { reason: "FORBIDDEN" };
      throw new EvaluationError(403, "FORBIDDEN", "Your role cannot use this evaluation operation");
    }
  };
}

export async function registerEvaluationRoutes(app: FastifyInstance, deps: EvaluationRouteDeps): Promise<void> {
  const analytics = deps.analytics ?? (() => analyticsClientFromEnv());
  await app.register(async (scope) => {
    scope.setErrorHandler((error, request, reply) => {
      const rid = String(request.id);
      if (error instanceof EvaluationError) {
        return sendApiError(reply, error.statusCode, error.code, error.message, { requestId: rid, ...error.extra });
      }
      const e = error as { statusCode?: number; code?: string; message?: string; validation?: unknown };
      if (e.validation || e.code === "FST_ERR_VALIDATION") return sendApiError(reply, 400, "VALIDATION_ERROR", e.message || "invalid request", { requestId: rid });
      if (e.statusCode === 429) return sendApiError(reply, 429, "RATE_LIMITED", e.message || "Too many requests", { requestId: rid });
      throw error;
    });

    // ── API-KAV-EVAL-001 ──
    scope.get("/api/v1/evaluation/models", {
      preValidation: guard(ROLES.listModels),
      schema: {
        querystring: {
          type: "object", additionalProperties: false,
          properties: { modelType: { type: "string", enum: [...MODEL_TYPES] }, status: { type: "string", enum: [...MODEL_STATUSES] } },
        },
      },
    }, async (request) => {
      const q = request.query as { modelType?: string; status?: string };
      return { items: await listModelVersions(deps.kavachPool, q) };
    });

    // ── API-KAV-EVAL-002 ──
    scope.get("/api/v1/evaluation/runs", {
      preValidation: guard(ROLES.listRuns),
      schema: {
        querystring: {
          type: "object", additionalProperties: false,
          properties: {
            modelVersionId: uuid, status: { type: "string", enum: [...RUN_STATUSES] },
            limit: { type: "string", pattern: "^[0-9]{1,3}$" }, cursor: { type: "string", maxLength: 512 },
          },
        },
      },
    }, async (request) => {
      const q = request.query as { modelVersionId?: string; status?: string; limit?: string; cursor?: string };
      const limit = q.limit === undefined ? 50 : Number(q.limit);
      if (!(limit >= 1 && limit <= 200)) throw new EvaluationError(400, "VALIDATION_ERROR", "limit must be 1..200");
      return listRuns(deps.kavachPool, { modelVersionId: q.modelVersionId, status: q.status, limit, cursor: q.cursor });
    });

    // ── API-KAV-EVAL-003 ──
    scope.post("/api/v1/evaluation/runs", {
      config: { auditAction: "evaluation.run" },
      preValidation: guard(ROLES.start),
      schema: {
        body: {
          type: "object", additionalProperties: false, required: ["modelVersionId"],
          properties: { modelVersionId: uuid, evalSetId: uuid },
        },
      },
    }, async (request, reply) => {
      const body = request.body as { modelVersionId: string; evalSetId?: string };
      const p = principalFromSession(request.authUser);
      const triggeredBy = p?.roles.includes(SVC_CI) ? "ci" : String(p?.userId);
      request.auditDetail = { modelVersionId: body.modelVersionId, evalSetId: body.evalSetId ?? null };
      try {
        const run = await startRun({ pool: deps.kavachPool, analytics }, body, triggeredBy);
        request.auditDetail = { modelVersionId: body.modelVersionId, evalSetId: run.evalSetId, evalRunId: run.evalRunId };
        return reply.code(202).send(run);
      } catch (e) {
        if (e instanceof EvaluationError) request.auditDetail = { ...request.auditDetail, reason: e.code };
        throw e;
      }
    });

    // ── API-KAV-EVAL-004 ──
    scope.get("/api/v1/evaluation/runs/:evalRunId", {
      preValidation: guard(ROLES.getRun),
      schema: { params: runParams },
    }, async (request) => {
      const { evalRunId } = request.params as { evalRunId: string };
      const run = await getRun(deps.kavachPool, evalRunId);
      if (!run) throw new EvaluationError(404, "NOT_FOUND", "evaluation run not found");
      return run;
    });

    // ── API-KAV-EVAL-006 ──
    scope.post("/api/v1/evaluation/runs/:evalRunId/cancel", {
      config: { auditAction: "evaluation.cancel" },
      preValidation: guard(ROLES.cancel),
      schema: { params: runParams },
    }, async (request) => {
      const { evalRunId } = request.params as { evalRunId: string };
      request.auditDetail = { evalRunId };
      try {
        return await cancelRun(deps.kavachPool, evalRunId);
      } catch (e) {
        if (e instanceof EvaluationError) request.auditDetail = { evalRunId, reason: e.code };
        throw e;
      }
    });

    // ── API-KAV-EVAL-005 ──
    scope.get("/api/v1/evaluation/runs/:evalRunId/report", {
      preValidation: guard(ROLES.report),
      schema: {
        params: runParams,
        querystring: { type: "object", additionalProperties: false, properties: { format: { type: "string", enum: ["html", "pdf", "json"] } } },
      },
    }, async (request, reply: FastifyReply) => {
      const { evalRunId } = request.params as { evalRunId: string };
      const format = (request.query as { format?: string }).format ?? "html";
      const r = await getRunReport(deps.kavachPool, evalRunId);
      if (!r) throw new EvaluationError(404, "NOT_FOUND", "evaluation run not found");
      if (r.status === "RUNNING") throw new EvaluationError(409, "CONFLICT", "the run is still RUNNING");
      if (!r.report) throw new EvaluationError(404, "NOT_FOUND", `No UAT report: run ${r.status}`);
      const report = r.report as unknown as UatReport;
      reply.header("Cache-Control", "no-store");
      if (format === "json") {
        reply.header("Content-Disposition", `inline; filename="uat-${evalRunId}.json"`);
        return reply.type("application/json").send(report);
      }
      if (format === "pdf") {
        reply.header("Content-Disposition", `inline; filename="uat-${evalRunId}.pdf"`);
        return reply.type("application/pdf").send(await renderPdf(report));
      }
      reply.header("Content-Disposition", `inline; filename="uat-${evalRunId}.html"`);
      return reply.type("text/html; charset=utf-8").send(renderHtml(report));
    });
  });
}
