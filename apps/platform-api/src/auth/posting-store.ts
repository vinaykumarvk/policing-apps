// Hierarchy + posting store contract (LLD FR-008 §7) and the rules shared by the Postgres and in-memory stores.
//
// D-2: every posting status is derived from the app's IST calendar date (todayIst(now) from the injected clock),
//      never from the database's current_date.
// D-3: SCHEDULED effective_from > today; ACTIVE from <= today AND (to IS NULL OR to >= today); ENDED to < today.
//      effective_to is the LAST day of the posting (inclusive).
import type { HierarchyLevel, PostingRole } from "./ap-roles";

export interface HierarchyNodeRecord {
  nodeId: string;
  code: string;
  level: HierarchyLevel;
  nameEn: string;
  nameTe: string;
  parentId: string | null;
  path: string;
  cctnsPsCd: string | null;
  latitude: number | null;
  longitude: number | null;
  active: boolean;
}

export type PostingStatus = "SCHEDULED" | "ACTIVE" | "ENDED";

export interface PostingRecord {
  postingId: string;
  userId: string;
  nodeId: string;
  nodePath: string;
  nodeLevel: HierarchyLevel;
  nodeNameEn: string;
  nodeNameTe: string;
  roleTemplate: PostingRole;
  isAdditionalCharge: boolean;
  effectiveFrom: string;
  effectiveTo: string | null;
  createdBy: string;
  createdAt: string;
}

/** Contract `Posting` (api.openapi.yaml) = record + derived status (nodeLevel is internal). */
export interface PostingView {
  postingId: string;
  userId: string;
  nodeId: string;
  nodePath: string;
  nodeNameEn: string;
  nodeNameTe: string;
  roleTemplate: string;
  isAdditionalCharge: boolean;
  effectiveFrom: string;
  effectiveTo: string | null;
  status: PostingStatus;
  createdBy: string;
  createdAt: string;
}

export interface PostingConflict {
  postingId: string;
  nodeId: string;
  nodeNameEn: string;
  nodeNameTe: string;
  effectiveFrom: string;
  effectiveTo: string | null;
}

export interface NodeSearch {
  q: string | null;
  level: HierarchyLevel | null;
  parentId: string | null;
  under: string | null;
  limit: number;
}

export interface NewPosting {
  postingId: string;
  userId: string;
  nodeId: string;
  roleTemplate: PostingRole;
  isAdditionalCharge: boolean;
  effectiveFrom: string;
  effectiveTo: string | null;
  createdBy: string;
}

export type CreatePostingResult =
  | { ok: true; posting: PostingRecord }
  | { ok: false; error: "POSTING_OVERLAP"; conflict: PostingConflict | null }
  | { ok: false; error: "POSTING_DATES_INVALID" };

export type EndPostingResult =
  | { ok: true; posting: PostingRecord; previousEffectiveTo: string | null }
  | { ok: false; error: "POSTING_NOT_FOUND" | "POSTING_HISTORY_IMMUTABLE" | "POSTING_DATES_INVALID" }
  | { ok: false; error: "POSTING_OVERLAP"; conflict: PostingConflict | null };

export type CancelPostingResult =
  | { ok: true; posting: PostingRecord }
  | { ok: false; error: "POSTING_NOT_FOUND" | "POSTING_HISTORY_IMMUTABLE" };

export interface PostingStore {
  searchNodes: (search: NodeSearch) => Promise<HierarchyNodeRecord[]>;
  /** Any node incl. inactive (API-PLAT-002). */
  getNode: (nodeId: string) => Promise<HierarchyNodeRecord | null>;
  /** Ancestors of `path` (excluding the node itself), root first. */
  getAncestors: (path: string, nodeId: string) => Promise<HierarchyNodeRecord[]>;
  /** ACTIVE postings at `today` (§7.1 order: substantive first, newest effective_from, posting_id). */
  activePostings: (userId: string, today: string) => Promise<PostingRecord[]>;
  /** All postings of a user, newest effective_from first, then newest created_at (§7.4). */
  listPostings: (userId: string) => Promise<PostingRecord[]>;
  createPosting: (posting: NewPosting) => Promise<CreatePostingResult>;
  /** PATCH (§7.6): one transaction with the row locked; rules decided by `decideEnd`. */
  endPosting: (userId: string, postingId: string, effectiveTo: string, today: string) => Promise<EndPostingResult>;
  /** DELETE (API-PLAT-011, T-UP-06): only SCHEDULED postings. */
  cancelPosting: (userId: string, postingId: string, today: string) => Promise<CancelPostingResult>;
}

const IST_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** D-2: `now` as a YYYY-MM-DD calendar date in Asia/Kolkata. */
export function todayIst(now: Date): string {
  return IST_DATE.format(now);
}

/** YYYY-MM-DD ± days (pure calendar arithmetic, UTC-based so DST never matters). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** true for a well-formed, real calendar date (2026-02-30 → false). */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d;
}

/** D-3 status at `today` (string compare is date compare for YYYY-MM-DD). */
export function postingStatus(posting: Pick<PostingRecord, "effectiveFrom" | "effectiveTo">, today: string): PostingStatus {
  if (posting.effectiveFrom > today) return "SCHEDULED";
  if (posting.effectiveTo !== null && posting.effectiveTo < today) return "ENDED";
  return "ACTIVE";
}

export function postingView(posting: PostingRecord, today: string): PostingView {
  return {
    postingId: posting.postingId,
    userId: posting.userId,
    nodeId: posting.nodeId,
    nodePath: posting.nodePath,
    nodeNameEn: posting.nodeNameEn,
    nodeNameTe: posting.nodeNameTe,
    roleTemplate: posting.roleTemplate,
    isAdditionalCharge: posting.isAdditionalCharge,
    effectiveFrom: posting.effectiveFrom,
    effectiveTo: posting.effectiveTo,
    status: postingStatus(posting, today),
    createdBy: posting.createdBy,
    createdAt: posting.createdAt,
  };
}

/**
 * SM-USER-POSTING end/correct rules (§7.6 step 4):
 *   ENDED → POSTING_HISTORY_IMMUTABLE; effectiveTo < effective_from → POSTING_DATES_INVALID;
 *   ACTIVE with a stored end date that would be extended → POSTING_HISTORY_IMMUTABLE (T-UP-05 shorten / T-UP-03 end ok);
 *   SCHEDULED → any effectiveTo >= effective_from (T-UP-04).
 */
export function decideEnd(
  posting: Pick<PostingRecord, "effectiveFrom" | "effectiveTo">,
  effectiveTo: string,
  today: string,
): null | "POSTING_HISTORY_IMMUTABLE" | "POSTING_DATES_INVALID" {
  const status = postingStatus(posting, today);
  if (status === "ENDED") return "POSTING_HISTORY_IMMUTABLE";
  if (effectiveTo < posting.effectiveFrom) return "POSTING_DATES_INVALID";
  if (status === "ACTIVE" && posting.effectiveTo !== null && effectiveTo > posting.effectiveTo) {
    return "POSTING_HISTORY_IMMUTABLE";
  }
  return null;
}

function rangesOverlap(aFrom: string, aTo: string | null, bFrom: string, bTo: string | null): boolean {
  return aFrom <= (bTo ?? "9999-12-31") && bFrom <= (aTo ?? "9999-12-31");
}

/** In-memory store (unit tests and fixtures). Same rules as the Postgres store, without the DB constraints' races. */
export function createInMemoryPostingStore(nodes: readonly HierarchyNodeRecord[]): PostingStore & { all: () => PostingRecord[] } {
  const byId = new Map(nodes.map((n) => [n.nodeId, { ...n }]));
  const postings: PostingRecord[] = [];
  const nlevel = (p: string) => p.split(".").length;
  const firstConflict = (userId: string, from: string, to: string | null, exceptId?: string): PostingConflict | null => {
    const hit = postings
      .filter((p) => p.userId === userId && !p.isAdditionalCharge && p.postingId !== exceptId)
      .filter((p) => rangesOverlap(p.effectiveFrom, p.effectiveTo, from, to))
      .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1))[0];
    return hit
      ? {
          postingId: hit.postingId,
          nodeId: hit.nodeId,
          nodeNameEn: hit.nodeNameEn,
          nodeNameTe: hit.nodeNameTe,
          effectiveFrom: hit.effectiveFrom,
          effectiveTo: hit.effectiveTo,
        }
      : null;
  };
  return {
    all: () => postings.map((p) => ({ ...p })),
    searchNodes: async (s) => {
      const q = s.q?.toLowerCase() ?? null;
      return [...byId.values()]
        .filter((n) => n.active)
        .filter((n) => !q || n.code.toLowerCase().startsWith(q) || n.nameEn.toLowerCase().includes(q) || n.nameTe.includes(s.q ?? ""))
        .filter((n) => !s.level || n.level === s.level)
        .filter((n) => !s.parentId || n.parentId === s.parentId)
        .filter((n) => !s.under || n.path === s.under || n.path.startsWith(`${s.under}.`))
        .sort((a, b) => nlevel(a.path) - nlevel(b.path) || a.nameEn.localeCompare(b.nameEn))
        .slice(0, s.limit);
    },
    getNode: async (id) => byId.get(id) ?? null,
    getAncestors: async (path, nodeId) =>
      [...byId.values()]
        .filter((n) => n.nodeId !== nodeId && (path === n.path || path.startsWith(`${n.path}.`)))
        .sort((a, b) => nlevel(a.path) - nlevel(b.path)),
    activePostings: async (userId, today) =>
      postings
        .filter((p) => p.userId === userId && postingStatus(p, today) === "ACTIVE")
        .sort(
          (a, b) =>
            Number(a.isAdditionalCharge) - Number(b.isAdditionalCharge) ||
            (a.effectiveFrom > b.effectiveFrom ? -1 : a.effectiveFrom < b.effectiveFrom ? 1 : 0) ||
            (a.postingId < b.postingId ? -1 : 1),
        )
        .map((p) => ({ ...p })),
    listPostings: async (userId) =>
      postings
        .filter((p) => p.userId === userId)
        .sort((a, b) => (a.effectiveFrom > b.effectiveFrom ? -1 : a.effectiveFrom < b.effectiveFrom ? 1 : a.createdAt > b.createdAt ? -1 : 1))
        .map((p) => ({ ...p })),
    createPosting: async (input) => {
      if (input.effectiveTo !== null && input.effectiveTo < input.effectiveFrom) return { ok: false, error: "POSTING_DATES_INVALID" };
      if (!input.isAdditionalCharge) {
        const conflict = firstConflict(input.userId, input.effectiveFrom, input.effectiveTo);
        if (conflict) return { ok: false, error: "POSTING_OVERLAP", conflict };
      }
      const node = byId.get(input.nodeId);
      if (!node) throw new Error("node missing");
      const record: PostingRecord = {
        ...input,
        nodePath: node.path,
        nodeLevel: node.level,
        nodeNameEn: node.nameEn,
        nodeNameTe: node.nameTe,
        createdAt: new Date().toISOString(),
      };
      postings.push(record);
      return { ok: true, posting: { ...record } };
    },
    endPosting: async (userId, postingId, effectiveTo, today) => {
      const row = postings.find((p) => p.postingId === postingId && p.userId === userId);
      if (!row) return { ok: false, error: "POSTING_NOT_FOUND" };
      const refused = decideEnd(row, effectiveTo, today);
      if (refused) return { ok: false, error: refused };
      if (!row.isAdditionalCharge) {
        const conflict = firstConflict(userId, row.effectiveFrom, effectiveTo, postingId);
        if (conflict) return { ok: false, error: "POSTING_OVERLAP", conflict };
      }
      const previousEffectiveTo = row.effectiveTo;
      row.effectiveTo = effectiveTo;
      return { ok: true, posting: { ...row }, previousEffectiveTo };
    },
    cancelPosting: async (userId, postingId, today) => {
      const index = postings.findIndex((p) => p.postingId === postingId && p.userId === userId);
      if (index < 0) return { ok: false, error: "POSTING_NOT_FOUND" };
      if (postingStatus(postings[index], today) !== "SCHEDULED") return { ok: false, error: "POSTING_HISTORY_IMMUTABLE" };
      const [removed] = postings.splice(index, 1);
      return { ok: true, posting: removed };
    },
  };
}
