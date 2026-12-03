// Shared route plumbing for the FR-011 routes (LLD FR-011 §4 "Principal and scope", §11 error cases).
//  - role guard runs as a preValidation hook, so a role the auth-matrix row denies gets 403 FORBIDDEN even for a request
//    whose query/body would not validate (TS-AUTHZ-01 deny cells);
//  - KavachHttpError / AnalyticsError / schema errors map to the ENV-API-CORE envelope inside the plugin scope;
//  - provenance of MV-based answers (BR-G1): computedAt = mv_refresh_log.refreshed_at of mv_fir_kpi, stale after 15 min.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendApiError } from "@puda/api-core";
import { KavachHttpError, principalFromSession, requireScope, type KavachPrincipal } from "../auth/principal";
import { AnalyticsError } from "../analytics/client";
import { CctnsDbUnavailable } from "../geo/crime-heads";
import type { Db } from "../geo/area";

/** Officer roles (auth-matrix rows "dgp … sho"). */
export const OFFICER_ROLES = ["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sp", "sdpo", "acp", "ci", "sho"] as const;
/** Sub-division and above (SR-RULE-CONFIG rows, hotspot recompute). */
export const SUBDIV_UP_ROLES = ["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sp", "sdpo", "acp"] as const;

export const ATTRIBUTION = "© OpenStreetMap contributors (ODbL)";

export interface Provenance {
  datasetProvenance: "synthetic";
  modelVersionId: string | null;
  computedAt: string | null;
  stale: boolean;
}

/** preValidation hook: the session principal must hold one of `roles`, else 403 FORBIDDEN (401 is the auth hook's). */
export function roleGuard(roles: readonly string[]) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const p = principalFromSession(request.authUser);
    if (!p) {
      sendApiError(reply, 401, "AUTHENTICATION_REQUIRED", "Missing authentication", { requestId: String(request.id) });
      return reply;
    }
    if (/^\s*(svc_|system:)/i.test(p.username) || !p.roles.some((r) => roles.includes(r))) {
      sendApiError(reply, 403, "FORBIDDEN", "Your role cannot use this feature", { requestId: String(request.id) });
      return reply;
    }
  };
}

/** principal + non-empty scope (403 SCOPE_NOT_RESOLVED). */
export function scoped(request: FastifyRequest): { principal: KavachPrincipal; scope: string[] } {
  const scope = requireScope(request);
  return { principal: principalFromSession(request.authUser) as KavachPrincipal, scope };
}

export function badRequest(message: string): KavachHttpError {
  return new KavachHttpError(400, "VALIDATION_ERROR", message);
}

/** Error mapping inside an FR-011 plugin scope. */
export function installErrorHandler(scope: FastifyInstance): void {
  scope.setErrorHandler((error, request, reply) => {
    const requestId = String(request.id);
    if (error instanceof KavachHttpError) return sendApiError(reply, error.statusCode, error.code, error.message, { requestId });
    if (error instanceof AnalyticsError) {
      if (error.code === "ANALYTICS_UNAVAILABLE") {
        return sendApiError(reply, 503, "ANALYTICS_UNAVAILABLE", "Analytics is unavailable", { requestId, reason: error.reason ?? "UPSTREAM_DOWN", retryAfterS: 30 });
      }
      return sendApiError(reply, error.statusCode, error.code, error.message, { requestId });
    }
    if (error instanceof CctnsDbUnavailable) {
      return sendApiError(reply, 503, "CCTNS_DB_UNAVAILABLE", "The CCTNS database is unavailable", { requestId, retryAfterS: 30 });
    }
    const e = error as { validation?: unknown; statusCode?: number; code?: string };
    if (e.validation || e.code === "FST_ERR_VALIDATION") return sendApiError(reply, 400, "VALIDATION_ERROR", (error as Error).message, { requestId });
    if (e.statusCode === 429) throw error;
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500 && e.code?.startsWith("FST_")) {
      return sendApiError(reply, 400, "VALIDATION_ERROR", "Bad request", { requestId });
    }
    request.log.error({ err: error }, "FR-011 route failed");
    return sendApiError(reply, 500, "INTERNAL_ERROR", "Unexpected error", { requestId });
  });
}

/**
 * Query over a dashboard MV. Before the first kpi-views-refresh run (fresh deploy) the MVs are unpopulated and Postgres
 * answers 55000: that reads as "no rows yet" (the provenance then says computedAt null, stale), never a 500.
 */
export async function mvQuery(db: Db, sql: string, params: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> {
  try {
    return await db.query(sql, params);
  } catch (e) {
    if ((e as { code?: string }).code === "55000") return { rows: [], rowCount: 0 };
    throw e;
  }
}

/** MV provenance (LLD §4): refreshed_at of mv_fir_kpi; stale after 15 minutes; no row → computedAt null, stale. */
export async function mvProvenance(db: Db, now: Date): Promise<Provenance> {
  const r = await db.query("SELECT refreshed_at FROM analytics.mv_refresh_log WHERE mv_name = 'mv_fir_kpi'");
  const at: Date | null = r.rows[0]?.refreshed_at ?? null;
  return {
    datasetProvenance: "synthetic",
    modelVersionId: null,
    computedAt: at ? at.toISOString() : null,
    stale: at === null || at.getTime() < now.getTime() - 15 * 60_000,
  };
}

/** Serving version = newest APPROVED of a model name (SM-MODEL-VERSION); null when none. */
export async function servingVersion(db: Db, modelName: string): Promise<string | null> {
  const r = await db.query(
    "SELECT model_version_id FROM kavach.model_version WHERE model_name = $1 AND status = 'APPROVED' ORDER BY created_at DESC LIMIT 1",
    [modelName],
  );
  return r.rows[0]?.model_version_id ?? null;
}

/**
 * JSON-schema fragments for query strings (the app runs AJV with coerceTypes: false, so query numbers/booleans arrive as
 * strings: they are pattern-checked here and range-checked by `intParam`).
 */
export const S = {
  nodePath: { type: "string", maxLength: 512, pattern: "^[a-z0-9_]+(\\.[a-z0-9_]+)*$" },
  int: { type: "string", pattern: "^[0-9]{1,6}$" },
  bool: { type: "string", enum: ["true", "false"] },
  head: { type: "string", maxLength: 8 },
  cursor: { type: "string", maxLength: 200 },
  dateTime: { type: "string", maxLength: 40 },
  date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
  uuid: { type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" },
} as const;

/** integer query parameter in [min, max] (default when absent), else 400 VALIDATION_ERROR naming the parameter. */
export function intParam(raw: string | undefined, name: string, def: number, min: number, max: number): number {
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${name} must be ${min}..${max}`);
  return n;
}

/** date-time query parameter (ISO 8601 with zone) → Date, else 400. */
export function instantParam(raw: string | undefined, name: string): Date | null {
  if (raw === undefined) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/.test(raw) || Number.isNaN(Date.parse(raw))) {
    throw badRequest(`${name} must be an ISO 8601 date-time with zone`);
  }
  return new Date(raw);
}

export function isoOrNull(d: Date | string | null | undefined): string | null {
  if (d === null || d === undefined) return null;
  return (d instanceof Date ? d : new Date(d)).toISOString();
}
