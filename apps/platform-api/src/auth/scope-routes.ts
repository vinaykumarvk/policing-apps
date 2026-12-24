// GET /api/v1/platform/me/scope (API-PLAT-006, AUTH-PLAT-006, SR-OWN) — LLD FR-008 §7.7. The caller's own resolved
// scope, for display only (INT-PLATFORM-SCOPE): services authorise from token claims, never from this endpoint.
import { AP_POSTING_ROLES, resolveScopePaths, scopeForLevel, type ScopeLevel } from "../../../../packages/authz/src";
import type { PlatformUser } from "./identity";
import { postingStatus, postingView, todayIst, type PostingRecord, type PostingStore } from "./posting-store";

export const MY_SCOPE_PATH = "/api/v1/platform/me/scope";

const LEVEL_BREADTH = ["STATE", "STATEWIDE_UNIT", "RANGE", "COMMISSIONERATE", "ZONE", "DISTRICT", "SUB_DIVISION", "CIRCLE", "POLICE_STATION"];

export async function handleMyScope(user: PlatformUser, store: PostingStore, now: Date): Promise<Response> {
  const today = todayIst(now);
  const active = await store.activePostings(user.userId, today);
  const all = await store.listPostings(user.userId);
  const current = all.filter((p) => postingStatus(p, today) !== "ENDED");
  const broadest = [...active].sort((a, b) => LEVEL_BREADTH.indexOf(a.nodeLevel) - LEVEL_BREADTH.indexOf(b.nodeLevel))[0];
  const scope: ScopeLevel = broadest ? scopeForLevel(broadest.nodeLevel) : user.jurisdiction.scope;
  const rankLevels = active
    .map((p) => AP_POSTING_ROLES[p.roleTemplate]?.rankLevel ?? null)
    .filter((r): r is NonNullable<typeof r> => r !== null);
  const primary: PostingRecord | undefined = active.find((p) => !p.isAdditionalCharge);
  return new Response(
    JSON.stringify({
      userId: user.userId,
      paths: resolveScopePaths(active.map((p) => ({ path: p.nodePath }))),
      scope,
      rankLevel: rankLevels.length ? Math.max(...rankLevels) : null,
      primaryPosting: primary ? postingView(primary, today) : null,
      postings: current.map((p) => postingView(p, today)),
      resolvedAt: now.toISOString(),
    }),
    { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
  );
}
