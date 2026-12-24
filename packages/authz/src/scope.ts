// SU-SCOPE-BINDER (packages/authz part) — LLD FR-008 §8, D-5, D-6.
// Scope = ltree descendant-or-self of the caller's posting paths. Pure functions; no DB.
import { AP_POSTING_ROLES, type HierarchyLevel, type PostingRole } from "./ap-roles";
import type { PostingClaim } from "./delegation";
import type { ScopeLevel } from "./claims";

/** ltree node path: lower-case labels joined by dots (contract NodePath). */
export const NODE_PATH_RE = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;

export type ScopeErrorCode = "OUT_OF_SCOPE" | "SCOPE_NOT_RESOLVED";

/**
 * Both codes are HTTP 403 (error-taxonomy ERR-SCOPE_NOT_RESOLVED / ERR-OUT_OF_SCOPE). `statusCode` lets every existing
 * Fastify error handler (`err.statusCode`, `err.code`) answer the ENV-API-CORE envelope without special-casing.
 */
export class ScopeError extends Error {
  readonly code: ScopeErrorCode;
  readonly statusCode = 403;
  constructor(code: ScopeErrorCode) {
    super(code);
    this.name = "ScopeError";
    this.code = code;
  }
}

/** true iff nodePath is one of scopePaths or a descendant of one (= ltree `nodePath <@ ANY(scopePaths)`). */
export function isWithinScope(nodePath: string, scopePaths: readonly string[]): boolean {
  return scopePaths.some((p) => nodePath === p || nodePath.startsWith(`${p}.`));
}

function nlevel(path: string): number {
  return path.split(".").length;
}

/**
 * D-5: union of the active postings' paths, de-duplicated and reduced (a path covered by another path in the set is
 * dropped), ordered by ascending nlevel, then lexical. No postings → [].
 */
export function resolveScopePaths(postings: ReadonlyArray<{ path: string }>): string[] {
  const unique = [...new Set(postings.map((p) => p.path))].sort((a, b) => nlevel(a) - nlevel(b) || (a < b ? -1 : a > b ? 1 : 0));
  const kept: string[] = [];
  for (const path of unique) {
    if (!isWithinScope(path, kept)) kept.push(path);
  }
  return kept;
}

/** One ACTIVE posting row joined with its node (§7.1 query). */
export interface ActivePostingRow {
  path: string;
  role_template: PostingRole;
  is_additional_charge: boolean;
  level?: HierarchyLevel;
  name_en: string;
}

/** D-6: the rank claim of one posting (RLR-POSTING). designation = "<role label en>, <node name_en>". */
export function postingClaim(row: ActivePostingRow): PostingClaim {
  const def = AP_POSTING_ROLES[row.role_template];
  return {
    path: row.path,
    rank: def ? def.rankCode : null,
    rank_level: def ? def.rankLevel : null,
    designation: def ? `${def.labelEn}, ${row.name_en}` : null,
    additionalCharge: row.is_additional_charge,
  };
}

/** §7.1: claim scope for a node level. */
export function scopeForLevel(level: HierarchyLevel): ScopeLevel {
  switch (level) {
    case "STATE":
    case "STATEWIDE_UNIT":
      return "state";
    case "RANGE":
    case "COMMISSIONERATE":
      return "range";
    case "ZONE":
    case "DISTRICT":
      return "district";
    case "SUB_DIVISION":
      return "subdivision";
    case "CIRCLE":
      return "circle";
    case "POLICE_STATION":
      return "station";
  }
}

/** Throws ScopeError('OUT_OF_SCOPE') unless nodePath is within scopePaths. */
export function assertWithinScope(nodePath: string, scopePaths: readonly string[]): void {
  if (!isWithinScope(nodePath, scopePaths)) throw new ScopeError("OUT_OF_SCOPE");
}

/** Throws ScopeError('SCOPE_NOT_RESOLVED') when the caller has no scope paths. */
export function requireScope(scopePaths: readonly string[] | undefined): string[] {
  if (!scopePaths || scopePaths.length === 0) throw new ScopeError("SCOPE_NOT_RESOLVED");
  return [...scopePaths];
}
