// Pure helpers for the posting editor (LLD FR-008 §11.2, D-2, D-3, D-4; UX VAL-018..021). No React, no I/O.
import type { HierarchyLevel, Posting, PostingRoleSummary } from "./platform-api";

/** RLR-POSTING (auth-matrix) — used when the server's role-templates response carries no posting_roles. */
export const DEFAULT_POSTING_ROLES: readonly PostingRoleSummary[] = [
  { id: "dgp", node_levels: ["STATE"], rank_level: 7 },
  { id: "addl_dgp", node_levels: ["STATE", "STATEWIDE_UNIT"], rank_level: 6 },
  { id: "range_ig", node_levels: ["RANGE", "COMMISSIONERATE"], rank_level: 5 },
  { id: "range_dig", node_levels: ["RANGE", "COMMISSIONERATE"], rank_level: 5 },
  { id: "cp", node_levels: ["DISTRICT", "COMMISSIONERATE"], rank_level: 4 },
  { id: "dcp", node_levels: ["ZONE"], rank_level: 4 },
  { id: "sp", node_levels: ["DISTRICT", "STATEWIDE_UNIT"], rank_level: 4 },
  { id: "sdpo", node_levels: ["SUB_DIVISION"], rank_level: 3 },
  { id: "acp", node_levels: ["SUB_DIVISION"], rank_level: 3 },
  { id: "ci", node_levels: ["CIRCLE"], rank_level: 2 },
  { id: "sho", node_levels: ["POLICE_STATION"], rank_level: 1 },
  { id: "analyst", node_levels: "any", rank_level: null },
];

/** Roles that may be posted at a node of `level` (analyst at every level). */
export function rolesForLevel(roles: readonly PostingRoleSummary[], level: HierarchyLevel): PostingRoleSummary[] {
  return roles.filter((role) => role.node_levels === "any" || role.node_levels.includes(level));
}

/** D-2: the IST calendar date of `now` as YYYY-MM-DD. */
export function todayIst(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Adds whole days to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Inclusive date ranges ('[]', open end = infinity) intersect — the posting_no_overlap rule. */
export function rangesOverlap(aFrom: string, aTo: string | null | undefined, bFrom: string, bTo: string | null | undefined): boolean {
  const aEnd = aTo ?? "9999-12-31";
  const bEnd = bTo ?? "9999-12-31";
  return aFrom <= bEnd && bFrom <= aEnd;
}

/** VAL-021: the first loaded SCHEDULED/ACTIVE substantive posting overlapping a new substantive posting. */
export function findSubstantiveOverlap(
  postings: readonly Posting[],
  from: string,
  to: string | null,
): Posting | null {
  return (
    postings.find(
      (p) => p.status !== "ENDED" && !p.isAdditionalCharge && rangesOverlap(p.effectiveFrom, p.effectiveTo, from, to),
    ) ?? null
  );
}

/** §11.2 End posting default: yesterday (IST) when the posting started on or before yesterday, else its start. */
export function defaultEndDate(posting: Pick<Posting, "effectiveFrom">, today: string): string {
  const yesterday = addDays(today, -1);
  return posting.effectiveFrom <= yesterday ? yesterday : posting.effectiveFrom;
}

/** Postings split for the two lists: current (SCHEDULED + ACTIVE) and history (ENDED, newest first). */
export function splitPostings(postings: readonly Posting[]): { current: Posting[]; history: Posting[] } {
  const byNewest = [...postings].sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : a.effectiveFrom > b.effectiveFrom ? -1 : 0));
  return {
    current: byNewest.filter((p) => p.status !== "ENDED"),
    history: byNewest.filter((p) => p.status === "ENDED"),
  };
}
