// Synthetic platform-api responses for the FR-008 posting-editor browser tests (TS-FR008-E2E-01).
// Hierarchy nodes copy apps/cctns-simulator/data/ap-hierarchy.json entries (synthetic master data); no real users.
// The in-browser mock keeps per-page posting state and applies the server rules the UI relies on
// (POSTING_OVERLAP with the `conflict` extra, IST-date status derivation).
import type { Page } from "@playwright/test";

export interface MockNode {
  nodeId: string;
  code: string;
  level: string;
  nameEn: string;
  nameTe: string;
  parentId: string | null;
  path: string;
  active: boolean;
}

function node(nodeId: string, level: string, nameEn: string, nameTe: string, parentId: string | null, path: string): MockNode {
  return { nodeId, code: nodeId, level, nameEn, nameTe, parentId, path, active: true };
}

export const NODES: MockNode[] = [
  node("AP", "STATE", "Andhra Pradesh", "ఆంధ్రప్రదేశ్", null, "ap"),
  node("RNG_GUNTUR", "RANGE", "Guntur Range", "గుంటూరు రేంజ్", "AP", "ap.rng_guntur"),
  node("2814", "DISTRICT", "Guntur", "గుంటూరు", "RNG_GUNTUR", "ap.rng_guntur.dst_2814"),
  node("2815", "DISTRICT", "Palnadu", "పల్నాడు", "RNG_GUNTUR", "ap.rng_guntur.dst_2815"),
  node("281401", "SUB_DIVISION", "Guntur Sub-Division 1", "గుంటూరు సబ్-డివిజన్ 1", "2814", "ap.rng_guntur.dst_2814.sdv_281401"),
  node(
    "28140101",
    "CIRCLE",
    "Guntur Circle 1",
    "గుంటూరు సర్కిల్ 1",
    "281401",
    "ap.rng_guntur.dst_2814.sdv_281401.cir_28140101",
  ),
  node(
    "28140001",
    "POLICE_STATION",
    "Guntur PS 01",
    "గుంటూరు పోలీస్ స్టేషన్ 01",
    "28140101",
    "ap.rng_guntur.dst_2814.sdv_281401.cir_28140101.ps_28140001",
  ),
];

const POSTING_ROLES = [
  { id: "dgp", role: "dgp", node_levels: ["STATE"], rank_level: 7 },
  { id: "addl_dgp", role: "addl_dgp", node_levels: ["STATE", "STATEWIDE_UNIT"], rank_level: 6 },
  { id: "range_ig", role: "range_ig", node_levels: ["RANGE", "COMMISSIONERATE"], rank_level: 5 },
  { id: "range_dig", role: "range_dig", node_levels: ["RANGE", "COMMISSIONERATE"], rank_level: 5 },
  { id: "cp", role: "cp", node_levels: ["DISTRICT"], rank_level: 4 },
  { id: "sp", role: "sp", node_levels: ["DISTRICT", "STATEWIDE_UNIT"], rank_level: 4 },
  { id: "sdpo", role: "sdpo", node_levels: ["SUB_DIVISION"], rank_level: 3 },
  { id: "acp", role: "acp", node_levels: ["SUB_DIVISION"], rank_level: 3 },
  { id: "ci", role: "ci", node_levels: ["CIRCLE"], rank_level: 2 },
  { id: "sho", role: "sho", node_levels: ["POLICE_STATION"], rank_level: 1 },
  { id: "analyst", role: "analyst", node_levels: "any", rank_level: null },
];

export const USERS = [
  { userId: "u-admin", username: "admin", displayName: "Platform Admin", persona: "platform_admin", orgId: "ap-police", status: "active" },
  { userId: "u-sp", username: "sp.guntur", displayName: "SP Guntur", persona: "ap_officer", orgId: "ap-police", status: "active" },
  { userId: "u-new", username: "ci.new", displayName: "New Officer", persona: "ap_officer", orgId: "ap-police", status: "active" },
];

export function todayIst(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

interface MockPosting {
  postingId: string;
  userId: string;
  nodeId: string;
  roleTemplate: string;
  isAdditionalCharge: boolean;
  effectiveFrom: string;
  effectiveTo: string | null;
  createdBy: string;
  createdAt: string;
}

function status(p: MockPosting, today: string): string {
  if (p.effectiveFrom > today) return "SCHEDULED";
  if (p.effectiveTo !== null && p.effectiveTo < today) return "ENDED";
  return "ACTIVE";
}

function view(p: MockPosting, today: string) {
  const n = NODES.find((x) => x.nodeId === p.nodeId)!;
  return { ...p, nodePath: n.path, nodeNameEn: n.nameEn, nodeNameTe: n.nameTe, status: status(p, today) };
}

function overlaps(a: MockPosting, from: string, to: string | null): boolean {
  return a.effectiveFrom <= (to ?? "9999-12-31") && from <= (a.effectiveTo ?? "9999-12-31");
}

export interface PostingMockState {
  postings: MockPosting[];
  created: unknown[];
  patched: unknown[];
}

/**
 * Routes every platform-api call the shell and the posting editor make. u-sp has an ACTIVE substantive SP posting at
 * Guntur (from 30 days ago, open-ended); u-new has none.
 */
export async function mockPostingApi(
  page: Page,
  opts: { signedIn?: boolean; existingIsAdditional?: boolean } = {},
): Promise<PostingMockState> {
  const today = todayIst();
  const state: PostingMockState = {
    postings: [
      {
        postingId: "pst-guntur",
        userId: "u-sp",
        nodeId: "2814",
        roleTemplate: "sp",
        isAdditionalCharge: opts.existingIsAdditional ?? false,
        effectiveFrom: addDays(today, -30),
        effectiveTo: null,
        createdBy: "u-admin",
        createdAt: `${addDays(today, -30)}T04:30:00Z`,
      },
      {
        postingId: "pst-old",
        userId: "u-sp",
        nodeId: "2815",
        roleTemplate: "sp",
        isAdditionalCharge: false,
        effectiveFrom: addDays(today, -400),
        effectiveTo: addDays(today, -31),
        createdBy: "u-admin",
        createdAt: `${addDays(today, -400)}T04:30:00Z`,
      },
    ],
    created: [],
    patched: [],
  };
  let seq = 0;
  const signedIn = opts.signedIn ?? true;

  await page.route("**/api/v1/platform/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();

    if (path.endsWith("/auth/session")) {
      return route.fulfill({
        json: signedIn
          ? { authenticated: true, user: { username: "admin", display_name: "Platform Admin", persona: "platform_admin" } }
          : { authenticated: false },
      });
    }
    if (path.endsWith("/auth/config")) return route.fulfill({ json: { password_only_login: false } });
    if (path.endsWith("/me")) {
      return route.fulfill({
        json: {
          schema_version: "platform.claims.v1",
          claim_version: 1,
          source_version: "idp-seed-v1",
          subject: { user_id: "u-admin", persona: "platform_admin", display_name: "Platform Admin", tenant_id: "ap-police", org_id: "ap-police" },
          modules: ["platform_admin"],
          domain_permissions: [{ domain: "platform", permissions: ["user:manage"] }],
          mfa_verified: true,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
        },
      });
    }
    if (path.endsWith("/apps")) {
      return route.fulfill({
        json: { registry_version: "platform.app_registry.v1", pagination: { limit: 100, offset: 0, total: 0, next_offset: null }, apps: [] },
      });
    }
    if (path.endsWith("/admin/users/role-templates")) {
      return route.fulfill({ json: { templates: [{ id: "ap_officer", label: "AP Police officer" }], posting_roles: POSTING_ROLES } });
    }
    if (path.endsWith("/admin/users") && method === "GET") return route.fulfill({ json: { users: USERS } });

    const nodeMatch = path.match(/\/hierarchy\/nodes(?:\/([^/]+))?$/);
    if (nodeMatch && method === "GET") {
      if (nodeMatch[1]) {
        const found = NODES.find((n) => n.nodeId === decodeURIComponent(nodeMatch[1]));
        if (!found) return route.fulfill({ status: 404, json: { error: { code: "HIERARCHY_NODE_NOT_FOUND" } } });
        const ancestors = NODES.filter((n) => found.path.startsWith(`${n.path}.`)).sort((a, b) => a.path.length - b.path.length);
        return route.fulfill({ json: { node: found, ancestors } });
      }
      const q = (url.searchParams.get("q") ?? "").trim().normalize("NFC");
      if (q.length < 2) return route.fulfill({ status: 400, json: { error: { code: "ADMIN_BODY_INVALID" } } });
      const lower = q.toLowerCase();
      const nodes = NODES.filter(
        (n) => n.code.toLowerCase().startsWith(lower) || n.nameEn.toLowerCase().includes(lower) || n.nameTe.includes(q),
      ).sort((a, b) => a.path.split(".").length - b.path.split(".").length || a.nameEn.localeCompare(b.nameEn));
      return route.fulfill({ json: { nodes } });
    }

    const postingsMatch = path.match(/\/admin\/users\/([^/]+)\/postings(?:\/([^/]+))?$/);
    if (postingsMatch) {
      const userId = decodeURIComponent(postingsMatch[1]);
      if (!USERS.some((u) => u.userId === userId)) return route.fulfill({ status: 404, json: { error: { code: "USER_NOT_FOUND" } } });
      if (method === "GET" && !postingsMatch[2]) {
        const list = state.postings
          .filter((p) => p.userId === userId)
          .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1))
          .map((p) => view(p, today));
        return route.fulfill({ json: { postings: list } });
      }
      if (method === "POST" && !postingsMatch[2]) {
        const body = request.postDataJSON() as {
          nodeId: string;
          roleTemplate: string;
          isAdditionalCharge?: boolean;
          effectiveFrom: string;
          effectiveTo?: string | null;
        };
        state.created.push(body);
        if (!body.isAdditionalCharge) {
          const clash = state.postings.find(
            (p) => p.userId === userId && !p.isAdditionalCharge && overlaps(p, body.effectiveFrom, body.effectiveTo ?? null),
          );
          if (clash) {
            const n = NODES.find((x) => x.nodeId === clash.nodeId)!;
            return route.fulfill({
              status: 409,
              json: {
                error: {
                  code: "POSTING_OVERLAP",
                  conflict: {
                    postingId: clash.postingId,
                    nodeId: clash.nodeId,
                    nodeNameEn: n.nameEn,
                    nodeNameTe: n.nameTe,
                    effectiveFrom: clash.effectiveFrom,
                    effectiveTo: clash.effectiveTo,
                  },
                },
              },
            });
          }
        }
        const created: MockPosting = {
          postingId: `pst-new-${++seq}`,
          userId,
          nodeId: body.nodeId,
          roleTemplate: body.roleTemplate,
          isAdditionalCharge: Boolean(body.isAdditionalCharge),
          effectiveFrom: body.effectiveFrom,
          effectiveTo: body.effectiveTo ?? null,
          createdBy: "u-admin",
          createdAt: new Date().toISOString(),
        };
        state.postings.push(created);
        return route.fulfill({ status: 201, json: { posting: view(created, today) } });
      }
      if (method === "PATCH" && postingsMatch[2]) {
        const body = request.postDataJSON() as { effectiveTo: string };
        state.patched.push(body);
        const target = state.postings.find((p) => p.postingId === decodeURIComponent(postingsMatch[2]) && p.userId === userId);
        if (!target) return route.fulfill({ status: 404, json: { error: { code: "POSTING_NOT_FOUND" } } });
        target.effectiveTo = body.effectiveTo;
        return route.fulfill({ json: { posting: view(target, today) } });
      }
    }
    return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
  });
  return state;
}
