// Domain-app data scoping (LLD FR-008 §9.2, D-8, D-9; SU-SCOPE-BINDER). Shared by dopams-api, forensic-api and
// social-media-api.
//
//   SSO session with scopePaths non-empty            → path mode: rows whose unit maps (organization_unit.hierarchy_path)
//                                                      to a node at or below one of the paths. Unmapped/NULL units are the
//                                                      state node `ap` (D-9) — visible only to a caller whose scope holds `ap`.
//   SSO session, scopePaths [] and tenant ap-police  → ScopeError SCOPE_NOT_RESOLVED (403); never defaults to any scope.
//   SSO session, scopePaths [] and another tenant     → legacy unit mode (KL/TG/PB demo personas, unchanged).
//   no scopePaths (direct login, dev/test only)       → legacy unit mode (FR-001 baseline unchanged).
import { NODE_PATH_RE, ScopeError } from "@policing-platform/authz";
import type { AuthPayload } from "../types";

export const AP_TENANT_ID = "ap-police";
/** D-9: the node an unmapped unit is treated as. */
export const UNMAPPED_UNIT_PATH = "ap";

export type DataScope = { mode: "paths"; paths: string[] } | { mode: "legacy"; unitId: string | null };

export function resolveDataScope(u: Pick<AuthPayload, "scopePaths" | "tenant" | "unitId"> | undefined | null): DataScope {
  if (!u) throw new ScopeError("SCOPE_NOT_RESOLVED");
  if (u.scopePaths === undefined) return { mode: "legacy", unitId: u.unitId ?? null };
  const paths = u.scopePaths.filter((p) => typeof p === "string" && NODE_PATH_RE.test(p));
  if (paths.length > 0) return { mode: "paths", paths };
  if (u.tenant === AP_TENANT_ID) throw new ScopeError("SCOPE_NOT_RESOLVED");
  return { mode: "legacy", unitId: u.unitId ?? null };
}

/**
 * SQL predicate: the unit's mapped path (or `ap` when unmapped/NULL) is at or below one of `$param::ltree[]`.
 * `unitIdSql` is a trusted column expression written by the route (never user input).
 */
export function unitPathPredicate(unitIdSql: string, param: number): string {
  return `COALESCE((SELECT ou.hierarchy_path FROM organization_unit ou WHERE ou.unit_id = ${unitIdSql}), '${UNMAPPED_UNIT_PATH}'::ltree) <@ ANY($${param}::ltree[])`;
}

export interface ScopePredicate {
  sql: string;
  value: unknown;
}

/**
 * paths  → { sql: unitPathPredicate(unitIdSql, param), value: paths }
 * legacy → the route's existing predicate (built by `legacy(param)`), unchanged; null when the route had none.
 */
export function scopeFilter(
  scope: DataScope,
  unitIdSql: string,
  param: number,
  legacy: (param: number, unitId: string | null) => ScopePredicate | null,
): ScopePredicate | null {
  if (scope.mode === "paths") return { sql: unitPathPredicate(unitIdSql, param), value: scope.paths };
  return legacy(param, scope.unitId);
}

/**
 * Convenience for the common "conditions[] + params[]" route shape: appends the scope predicate (if any) and its
 * value. Returns true when a predicate was added.
 */
export function pushScopeCondition(
  scope: DataScope,
  unitIdSql: string,
  conditions: string[],
  params: unknown[],
  legacy: (param: number, unitId: string | null) => ScopePredicate | null,
): boolean {
  const predicate = scopeFilter(scope, unitIdSql, params.length + 1, legacy);
  if (!predicate) return false;
  conditions.push(predicate.sql);
  params.push(predicate.value);
  return true;
}

/** The legacy "unit_id = $n" filter most routes used before FR-008 (no filter when the session has no unit). */
export function legacyUnitEquals(unitIdSql: string): (param: number, unitId: string | null) => ScopePredicate | null {
  return (param, unitId) => (unitId ? { sql: `${unitIdSql} = $${param}::uuid`, value: unitId } : null);
}
