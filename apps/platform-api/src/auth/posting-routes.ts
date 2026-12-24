// Posting administration (LLD FR-008 §7.4-7.6; SM-USER-POSTING T-UP-01/03/04/05 and T-UP-06 via API-PLAT-011):
//   GET    /api/v1/platform/admin/users/{userId}/postings               (API-PLAT-003, AUTH-PLAT-003)
//   POST   /api/v1/platform/admin/users/{userId}/postings               (API-PLAT-004, AUTH-PLAT-004) audit posting:create
//   PATCH  /api/v1/platform/admin/users/{userId}/postings/{postingId}   (API-PLAT-005, AUTH-PLAT-005) audit posting:end
//   DELETE /api/v1/platform/admin/users/{userId}/postings/{postingId}   (API-PLAT-011, AUTH-PLAT-011) audit posting:cancel
// The gateway has already required an admin session (user:manage on domain platform; 401 AUTH_REQUIRED /
// 403 USER_MANAGE_PERMISSION_REQUIRED, denials recorded). Every write is audited with actor, target and detail.
import { randomUUID } from "node:crypto";
import { isPostingRole, roleAllowedAtLevel } from "./ap-roles";
import { audit, type AdminRouteContext } from "./admin-routes";
import {
  isCalendarDate,
  postingStatus,
  postingView,
  todayIst,
  type PostingConflict,
  type PostingStore,
} from "./posting-store";

const USERS_PREFIX = "/api/v1/platform/admin/users/";
const CREATE_KEYS = new Set(["nodeId", "roleTemplate", "isAdditionalCharge", "effectiveFrom", "effectiveTo"]);
const END_KEYS = new Set(["effectiveTo", "reason"]);

export interface PostingRouteContext extends AdminRouteContext {
  postingStore: PostingStore;
}

/** { userId, postingId? } when the path is a posting route, else null. */
export function matchPostingRoute(pathname: string): { userId: string; postingId: string | null } | null {
  if (!pathname.startsWith(USERS_PREFIX)) return null;
  const segments = pathname.slice(USERS_PREFIX.length).split("/");
  if (segments.length < 2 || segments[1] !== "postings" || segments.length > 3) return null;
  if (segments.some((s) => s === "")) return null;
  try {
    return {
      userId: decodeURIComponent(segments[0]),
      postingId: segments.length === 3 ? decodeURIComponent(segments[2]) : null,
    };
  } catch {
    return null;
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

const err = (status: number, code: string, extra: Record<string, unknown> = {}) => json(status, { error: { code, ...extra } });

async function readObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function conflictBody(conflict: PostingConflict | null): Record<string, unknown> {
  return conflict ? { conflict } : {};
}

export async function handlePostingRoute(
  request: Request,
  context: PostingRouteContext,
  match: { userId: string; postingId: string | null },
): Promise<Response | null> {
  const now = (context.now ?? (() => new Date()))();
  const today = todayIst(now);
  const { userId, postingId } = match;

  if (postingId === null && request.method === "GET") {
    if (!(await context.store.getUserById(userId))) return err(404, "USER_NOT_FOUND");
    const postings = await context.postingStore.listPostings(userId);
    return json(200, { postings: postings.map((p) => postingView(p, today)) });
  }

  if (postingId === null && request.method === "POST") {
    // §7.5 step 2: shape (ADMIN_BODY_INVALID)
    const body = await readObject(request);
    if (!body || Object.keys(body).some((key) => !CREATE_KEYS.has(key))) return err(400, "ADMIN_BODY_INVALID");
    const { nodeId, roleTemplate, isAdditionalCharge, effectiveFrom, effectiveTo } = body;
    if (typeof nodeId !== "string" || nodeId.trim() === "" || nodeId.length > 128) return err(400, "ADMIN_BODY_INVALID");
    if (typeof roleTemplate !== "string") return err(400, "ADMIN_BODY_INVALID");
    if (!isCalendarDate(effectiveFrom)) return err(400, "ADMIN_BODY_INVALID");
    if (effectiveTo !== undefined && effectiveTo !== null && !isCalendarDate(effectiveTo)) return err(400, "ADMIN_BODY_INVALID");
    if (isAdditionalCharge !== undefined && typeof isAdditionalCharge !== "boolean") return err(400, "ADMIN_BODY_INVALID");
    // step 3
    if (!isPostingRole(roleTemplate)) return err(400, "ROLE_TEMPLATE_UNKNOWN");
    // step 4 (D-4: new postings start today or later)
    const to = typeof effectiveTo === "string" ? effectiveTo : null;
    if ((to !== null && to < effectiveFrom) || effectiveFrom < today) return err(400, "POSTING_DATES_INVALID");
    // steps 5-7
    if (!(await context.store.getUserById(userId))) return err(404, "USER_NOT_FOUND");
    const node = await context.postingStore.getNode(nodeId);
    if (!node || !node.active) return err(404, "HIERARCHY_NODE_NOT_FOUND");
    if (!roleAllowedAtLevel(roleTemplate, node.level, node.path)) return err(400, "POSTING_ROLE_LEVEL_MISMATCH");
    // step 8
    const result = await context.postingStore.createPosting({
      postingId: `pst-${randomUUID()}`,
      userId,
      nodeId: node.nodeId,
      roleTemplate,
      isAdditionalCharge: isAdditionalCharge === true,
      effectiveFrom,
      effectiveTo: to,
      createdBy: context.claims.subject.user_id,
    });
    if (!result.ok) {
      return result.error === "POSTING_OVERLAP"
        ? err(409, "POSTING_OVERLAP", conflictBody(result.conflict))
        : err(400, "POSTING_DATES_INVALID");
    }
    const posting = result.posting;
    await audit(context, request, "platform.admin.posting:create", userId, {
      user_id: userId,
      posting_id: posting.postingId,
      node_id: posting.nodeId,
      node_path: posting.nodePath,
      role_template: posting.roleTemplate,
      is_additional_charge: posting.isAdditionalCharge,
      effective_from: posting.effectiveFrom,
      effective_to: posting.effectiveTo,
    });
    return json(201, { posting: postingView(posting, today) });
  }

  if (postingId !== null && request.method === "PATCH") {
    const body = await readObject(request);
    if (!body || Object.keys(body).some((key) => !END_KEYS.has(key))) return err(400, "ADMIN_BODY_INVALID");
    if (!isCalendarDate(body.effectiveTo)) return err(400, "ADMIN_BODY_INVALID");
    if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 500)) {
      return err(400, "ADMIN_BODY_INVALID");
    }
    const effectiveTo = body.effectiveTo;
    if (!(await context.store.getUserById(userId))) return err(404, "USER_NOT_FOUND");
    const result = await context.postingStore.endPosting(userId, postingId, effectiveTo, today);
    if (!result.ok) {
      if (result.error === "POSTING_NOT_FOUND") return err(404, "POSTING_NOT_FOUND");
      if (result.error === "POSTING_HISTORY_IMMUTABLE") return err(409, "POSTING_HISTORY_IMMUTABLE");
      if (result.error === "POSTING_OVERLAP") return err(409, "POSTING_OVERLAP", conflictBody(result.conflict));
      return err(400, "POSTING_DATES_INVALID");
    }
    await audit(context, request, "platform.admin.posting:end", userId, {
      user_id: userId,
      posting_id: postingId,
      old_effective_to: result.previousEffectiveTo,
      new_effective_to: result.posting.effectiveTo,
      reason: typeof body.reason === "string" ? body.reason : null,
      status: postingStatus(result.posting, today),
    });
    return json(200, { posting: postingView(result.posting, today) });
  }

  if (postingId !== null && request.method === "DELETE") {
    if (!(await context.store.getUserById(userId))) return err(404, "USER_NOT_FOUND");
    const result = await context.postingStore.cancelPosting(userId, postingId, today);
    if (!result.ok) {
      return result.error === "POSTING_NOT_FOUND" ? err(404, "POSTING_NOT_FOUND") : err(409, "POSTING_HISTORY_IMMUTABLE");
    }
    await audit(context, request, "platform.admin.posting:cancel", userId, {
      user_id: userId,
      posting_id: postingId,
      node_id: result.posting.nodeId,
      effective_from: result.posting.effectiveFrom,
      effective_to: result.posting.effectiveTo,
    });
    return new Response(null, { status: 204 });
  }

  // Other methods: not a posting operation — the caller falls through to the existing admin router (404).
  return null;
}
