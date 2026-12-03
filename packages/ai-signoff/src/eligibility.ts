/**
 * Pure sign-off eligibility (LLD FR-012 §4.3, D-3; SR-SIGNER; Gate C F-006). NO imports: kavach-ui imports this file
 * (`@puda/ai-signoff/eligibility`) to show view-only reasons, and signoff.ts uses it for the server-side pre-check.
 * The signer posting comes ONLY from server-verified claims (session launch postings or delegation-token postings) —
 * never from a request body. The database re-checks every rule (trg_ai_signoff_validate).
 */

/** Structural copy of @policing-platform/authz PostingClaim (no import, see header). */
export interface EligibilityPosting {
  path: string;
  rank: string | null;
  rank_level: number | null;
  designation: string | null;
  additionalCharge?: boolean;
}

export interface EligibleSigner {
  rank: string;
  rankLevel: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  designation: string;
  nodePath: string;
}

export type IneligibleReason = "OWN_REQUEST" | "RANK" | "OUT_OF_SCOPE" | "NO_POSTING" | "NOT_PENDING" | "EXPIRED";

/** Thrown (as a plain object) by signerFromClaims; signoff.ts converts it to a SignoffError (403). */
export interface EligibilityError {
  code: "SIGNER_POSTING_REQUIRED" | "AI_SIGNOFF_OUT_OF_SCOPE";
}

/** ltree descendant-or-self: `node <@ ancestor`. */
export function covers(ancestor: string, node: string): boolean {
  return node === ancestor || node.startsWith(ancestor + ".");
}

function nlevel(path: string): number {
  return path.split(".").length;
}

/**
 * D-3: no posting with a rank_level → SIGNER_POSTING_REQUIRED; ranked postings exist but none covers the output node →
 * AI_SIGNOFF_OUT_OF_SCOPE; otherwise the covering ranked posting with the LONGEST path (never widens), ties → highest
 * rank_level, then path ascending.
 */
export function signerFromClaims(p: { postings: readonly EligibilityPosting[] }, outputNodePath: string): EligibleSigner {
  const ranked = (p.postings ?? []).filter(
    (x) => x && typeof x.path === "string" && x.rank_level != null && x.rank != null && Number.isInteger(x.rank_level) && x.rank_level >= 1 && x.rank_level <= 7,
  );
  if (ranked.length === 0) throw { code: "SIGNER_POSTING_REQUIRED" } as EligibilityError;
  const cands = ranked.filter((x) => covers(x.path, outputNodePath));
  if (cands.length === 0) throw { code: "AI_SIGNOFF_OUT_OF_SCOPE" } as EligibilityError;
  const best = [...cands].sort((a, b) => {
    const d = nlevel(b.path) - nlevel(a.path);
    if (d !== 0) return d;
    const r = (b.rank_level as number) - (a.rank_level as number);
    if (r !== 0) return r;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  })[0];
  return {
    rank: best.rank as string,
    rankLevel: best.rank_level as EligibleSigner["rankLevel"],
    designation: best.designation ?? (best.rank as string),
    nodePath: best.path,
  };
}

function norm(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * View-only reason for a queue item (UI) in the order NOT_PENDING → EXPIRED → OWN_REQUEST → NO_POSTING / OUT_OF_SCOPE →
 * RANK. Advisory only: the server decides (signOffAndApply + the database triggers).
 */
export function isSignableBy(
  p: { username: string; postings: readonly EligibilityPosting[] },
  item: { requestedBy: string; nodePath: string; minRankLevel: number; status: string; expiresAt: string | null },
  now: Date,
): { signable: true } | { signable: false; reason: IneligibleReason } {
  if (item.status !== "PENDING_REVIEW") return { signable: false, reason: "NOT_PENDING" };
  if (item.expiresAt !== null && item.expiresAt !== undefined && new Date(item.expiresAt).getTime() <= now.getTime()) {
    return { signable: false, reason: "EXPIRED" };
  }
  if (norm(item.requestedBy) === norm(p.username)) return { signable: false, reason: "OWN_REQUEST" };
  let signer: EligibleSigner;
  try {
    signer = signerFromClaims(p, item.nodePath);
  } catch (e) {
    return { signable: false, reason: (e as EligibilityError).code === "SIGNER_POSTING_REQUIRED" ? "NO_POSTING" : "OUT_OF_SCOPE" };
  }
  if (signer.rankLevel < item.minRankLevel) return { signable: false, reason: "RANK" };
  return { signable: true };
}
