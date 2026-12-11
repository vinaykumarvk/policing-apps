// Scope translation and visibility (ADR-006 D-P5-4; the same translation as the entity registry, D-P5-3). Envelope scope
// nodes are free strings; token scope nodes are ltree paths. One translation from the committed hierarchy file
// apps/cctns-simulator/data/ap-hierarchy.json (copied into the image at the same repo-relative path):
//   - a node matching the ltree path pattern stays as it is;
//   - "ps:<cd>" becomes the path of that police station;
//   - anything else becomes "ap" (state level only).
// Read-side rows store the translated paths (scope_paths text[]). Queries filter in SQL with scopePredicate (a path is
// within a token node when it equals it or descends from it — the semantics of @policing-platform/authz isWithinScope),
// so a row outside the token's scope is never counted or returned.
import fs from "node:fs";
import path from "node:path";
import { isWithinScope, NODE_PATH_RE } from "@policing-platform/authz";

export const STATE_PATH = "ap";
/** apps/cctns-simulator/data/ap-hierarchy.json, resolved from src/ (tsx) and dist/ (compiled) alike. */
export const HIERARCHY_FILE = path.resolve(__dirname, "..", "..", "cctns-simulator", "data", "ap-hierarchy.json");

export type StationPaths = ReadonlyMap<string, string>;

interface HierarchyNode {
  cctns_ps_cd?: string | number | null;
  path?: string;
}

/** cctns_ps_cd → ltree path of every station in the hierarchy file. Throws when the file is missing or unreadable. */
export function loadStationPaths(file: string = HIERARCHY_FILE): StationPaths {
  const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { nodes?: HierarchyNode[] };
  if (!Array.isArray(doc.nodes)) throw new Error("ap-hierarchy.json has no nodes[]");
  const out = new Map<string, string>();
  for (const n of doc.nodes) {
    if (n.cctns_ps_cd === null || n.cctns_ps_cd === undefined || typeof n.path !== "string") continue;
    if (NODE_PATH_RE.test(n.path)) out.set(String(n.cctns_ps_cd), n.path);
  }
  return out;
}

/** One envelope scope node → one token-comparable path. */
export function translateNode(node: string, stations: StationPaths): string {
  if (NODE_PATH_RE.test(node)) return node;
  const m = /^ps:(.+)$/.exec(node);
  if (m) return stations.get(m[1]) ?? STATE_PATH;
  return STATE_PATH;
}

/** Envelope scope nodes → sorted unique paths (never empty: no node → "ap"). */
export function translateNodes(nodes: readonly string[], stations: StationPaths): string[] {
  const out = new Set(nodes.map((n) => translateNode(n, stations)));
  if (out.size === 0) out.add(STATE_PATH);
  return [...out].sort();
}

/** The token's ltree scope paths (anything else is dropped; an empty list sees nothing). */
export function tokenScope(nodes: readonly string[] | null | undefined): string[] {
  return (nodes ?? []).filter((n) => typeof n === "string" && NODE_PATH_RE.test(n));
}

/** In-process check with the authz helper (used for rows already filtered in SQL and in tests). */
export function recordVisible(recordPaths: readonly string[], scope: readonly string[]): boolean {
  return scope.length > 0 && recordPaths.some((p) => isWithinScope(p, scope));
}

/**
 * SQL predicate: one of `column` (text[] of ltree paths) is within the token scope bound at parameter `$param`
 * (text[]). Equal, or a descendant ("<node>." prefix). An empty token scope matches nothing.
 */
export function scopePredicate(column: string, param: number): string {
  return `EXISTS (SELECT 1 FROM unnest(${column}) AS sp(p), unnest($${param}::text[]) AS tn(n) WHERE sp.p = tn.n OR left(sp.p, length(tn.n) + 1) = tn.n || '.')`;
}
