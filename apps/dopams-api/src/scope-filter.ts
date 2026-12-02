// FR-008 §9.3 (AP KAVACH P07): route-level data scoping. Path mode (SSO sessions carrying posting paths) replaces the
// route's legacy unit predicate at the SAME parameter slot, so every query keeps its parameter layout; legacy mode
// (direct login, non-AP tenants without paths) returns the route's existing predicate and value unchanged (D-8).
// Unmapped/NULL units are the state node `ap` (D-9). Resolve the scope BEFORE a route's try/catch so ScopeError
// (403 SCOPE_NOT_RESOLVED / OUT_OF_SCOPE) reaches the app error handler instead of a generic 500.
import type { FastifyRequest } from "fastify";
import { resolveDataScope, scopeFilter, unitPathPredicate, type DataScope } from "@puda/api-core";

export type { DataScope };

export function dataScope(request: FastifyRequest): DataScope {
  return resolveDataScope(request.authUser);
}

/**
 * The scope predicate for one parameter slot. `legacySql` is the route's pre-FR-008 predicate text for `$param`
 * and `legacyValue` its value (normally the session unitId or null).
 */
export function scopeSlot(
  scope: DataScope,
  unitIdSql: string,
  param: number,
  legacySql: string,
  legacyValue: unknown,
): { sql: string; value: unknown } {
  return scopeFilter(scope, unitIdSql, param, () => ({ sql: legacySql, value: legacyValue }))!;
}

/** Path-mode predicate only (for routes whose legacy branch has no unit predicate at all). */
export function pathPredicate(unitIdSql: string, param: number): string {
  return unitPathPredicate(unitIdSql, param);
}

/**
 * Is the given unit inside the caller's path scope? Used to refuse (not widen) an explicit unit filter supplied by
 * the caller (review criterion "out-of-scope filters refused not widened").
 */
export const UNIT_IN_SCOPE_SQL = `SELECT 1 FROM organization_unit ou
  WHERE ou.unit_id = $1::uuid AND COALESCE(ou.hierarchy_path, 'ap'::ltree) <@ ANY($2::ltree[])`;

/**
 * Dashboard shape: one WHERE clause (from buildFilterClauses, built WITHOUT the unit filter in path mode) reused over
 * several single-table queries. Path mode appends the path predicate qualified per table; legacy mode returns the
 * route's existing filter unchanged.
 */
export function tableScopedFilter(
  scope: DataScope,
  whereClause: string,
  params: unknown[],
  legacy: { sql: string; params: unknown[] },
): { filterFor: (table: string) => string; params: unknown[] } {
  if (scope.mode !== "paths") return { filterFor: () => legacy.sql, params: legacy.params };
  const p = params.length + 1;
  return {
    filterFor: (table) => `${whereClause ? `${whereClause} AND` : "WHERE"} ${unitPathPredicate(`${table}.unit_id`, p)}`,
    params: [...params, scope.paths],
  };
}
