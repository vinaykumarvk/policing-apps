// Scope-limited node picker (LLD FR-011 §8.2, API-KAV-CFG-003): only nodes at or below the caller's scope.
import { apiFetch, qs } from "./client";

export type HierarchyLevel = "STATE" | "RANGE" | "COMMISSIONERATE" | "DISTRICT" | "SUB_DIVISION" | "CIRCLE" | "POLICE_STATION" | "STATEWIDE_UNIT";

export interface HierarchyNode {
  nodePath: string;
  level: HierarchyLevel;
  code: string;
  nameEn: string;
  nameTe: string;
  bbox?: [number, number, number, number] | null;
}

export function fetchNodes(p: { q?: string; under?: string; level?: HierarchyLevel; limit?: number }): Promise<{ items: HierarchyNode[] }> {
  return apiFetch<{ items: HierarchyNode[] }>(`/v1/kavach/hierarchy/nodes${qs({ q: p.q, under: p.under, level: p.level, limit: p.limit ?? 20 })}`);
}

const resolved = new Map<string, HierarchyNode>();

/** The node itself (`under=<node>` lists it first, ORDER BY nlevel); cached per page load. */
export async function resolveNode(nodePath: string): Promise<HierarchyNode | null> {
  const hit = resolved.get(nodePath);
  if (hit) return hit;
  const r = await fetchNodes({ under: nodePath, limit: 1 });
  const n = (r.items ?? []).find((i) => i.nodePath === nodePath) ?? null;
  if (n) resolved.set(nodePath, n);
  return n;
}

export function nodeName(n: Pick<HierarchyNode, "nameEn" | "nameTe"> | null | undefined, lang: string, fallback: string): string {
  if (!n) return fallback;
  return lang === "te" ? n.nameTe || n.nameEn : n.nameEn;
}

/** true when `path` equals or lies under one of `scope` (client mirror of SU-SCOPE-BINDER; the server decides). */
export function withinScope(path: string, scope: readonly string[]): boolean {
  return scope.some((s) => path === s || path.startsWith(`${s}.`));
}

/** Default area/node: the posting with the longest path (ties: lexically first), else the longest scope path. */
export function homeNode(user: { postings?: Array<{ path: string }>; scopePaths: string[] }): string | null {
  const pick = (paths: string[]) =>
    [...paths].sort((a, b) => b.split(".").length - a.split(".").length || (a < b ? -1 : a > b ? 1 : 0))[0] ?? null;
  const posted = (user.postings ?? []).map((p) => p.path).filter((p) => typeof p === "string" && p.length > 0);
  return pick(posted.length > 0 ? posted : user.scopePaths);
}
