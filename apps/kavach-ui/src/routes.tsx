// kavach-ui route table and role navigation (UX handoff §3 navigation matrix, SCR-001 "Navigation by role";
// AT-FR008-E04; TS-AUTHZ-01 shell routes). The nav never shows an item the role lacks; a direct visit to such a route
// renders the PermissionNotice. Screens arrive with their phases (FR-004 query, FR-006 images, FR-011 map/alerts/
// dashboards, FR-012 sign-off, FR-013 evaluation, FR-014 patrol plans); until then each route renders its page frame.
import type { SessionUser } from "./auth/session";

export type RouteId =
  | "dashboard"
  | "map"
  | "alerts"
  | "alert-rules"
  | "signoff"
  | "recommendations"
  | "query"
  | "images"
  | "evaluation";

export type NavGroup = "monitor" | "decide" | "analyse";

export interface RouteDef {
  id: RouteId;
  navKey: string;
  group: NavGroup;
  /** needs a data scope (posting); evaluation stays viewable without one (SCR-001 no_posting) */
  dataScoped: boolean;
  /** 24×24 stroke icon path */
  icon: string;
}

export const ROUTES: readonly RouteDef[] = [
  { id: "dashboard", navKey: "nav.dashboard", group: "monitor", dataScoped: true, icon: "M3 13h8V3H3zM13 21h8V11h-8zM3 21h8v-6H3zM13 3v6h8V3z" },
  { id: "map", navKey: "nav.map", group: "monitor", dataScoped: true, icon: "M9 4 3 6v14l6-2 6 2 6-2V4l-6 2zM9 4v14M15 6v14" },
  { id: "alerts", navKey: "nav.alerts", group: "monitor", dataScoped: true, icon: "M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0" },
  { id: "alert-rules", navKey: "nav.alert_rules", group: "monitor", dataScoped: true, icon: "M4 6h16M4 12h10M4 18h6M18 14l2 2-4 4-2-2z" },
  { id: "signoff", navKey: "nav.signoff", group: "decide", dataScoped: true, icon: "M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" },
  { id: "recommendations", navKey: "nav.recommendations", group: "decide", dataScoped: true, icon: "M12 2 4 6v6c0 5 3.5 8.5 8 10 4.5-1.5 8-5 8-10V6z" },
  { id: "query", navKey: "nav.query", group: "analyse", dataScoped: true, icon: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" },
  { id: "images", navKey: "nav.images", group: "analyse", dataScoped: true, icon: "M3 5h18v14H3zM8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3M21 15l-5-5L5 19" },
  { id: "evaluation", navKey: "nav.evaluation", group: "analyse", dataScoped: false, icon: "M3 3v18h18M7 15l4-4 3 3 5-6" },
];

export const NAV_GROUPS: ReadonlyArray<{ id: NavGroup; labelKey: string }> = [
  { id: "monitor", labelKey: "nav.group_monitor" },
  { id: "decide", labelKey: "nav.group_decide" },
  { id: "analyse", labelKey: "nav.group_analyse" },
];

/** Navigation-matrix columns (UX handoff §3). */
export type RoleClass = "state_range_district" | "subdivision" | "circle" | "station" | "analyst" | "admin";

const STATE_RANGE_DISTRICT = ["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sp"];
const SUBDIVISION = ["sdpo", "acp"];

/** The broadest officer posting decides the column; analyst and administrator follow; anything else = admin column. */
export function roleClassOf(roles: readonly string[]): RoleClass {
  if (roles.some((r) => STATE_RANGE_DISTRICT.includes(r))) return "state_range_district";
  if (roles.some((r) => SUBDIVISION.includes(r))) return "subdivision";
  if (roles.includes("ci")) return "circle";
  if (roles.includes("sho")) return "station";
  if (roles.includes("analyst")) return "analyst";
  return "admin";
}

const ALLOWED: Record<RoleClass, readonly RouteId[]> = {
  state_range_district: ["dashboard", "map", "alerts", "alert-rules", "signoff", "recommendations", "query", "images", "evaluation"],
  subdivision: ["dashboard", "map", "alerts", "alert-rules", "signoff", "query", "images", "evaluation"],
  circle: ["dashboard", "map", "alerts", "signoff", "query", "images", "evaluation"],
  station: ["dashboard", "map", "alerts", "signoff", "query", "images", "evaluation"],
  // requirements v1.9 R-05 / UX handoff Amendment R-05: the district crime analyst generates patrol plans on SCR-011
  analyst: ["query", "images", "recommendations", "evaluation"],
  admin: ["evaluation"],
};

/** Bottom nav < 48rem (max 5 tabs incl. More; SCR-001 mobile layout). */
const BOTTOM: Record<RoleClass, readonly RouteId[]> = {
  state_range_district: ["dashboard", "map", "alerts", "signoff"],
  subdivision: ["dashboard", "map", "alerts", "signoff"],
  circle: ["dashboard", "map", "alerts", "signoff"],
  station: ["dashboard", "map", "alerts", "query"],
  analyst: ["query", "images", "recommendations", "evaluation"],
  admin: [],
};

const HOME: Record<RoleClass, RouteId> = {
  state_range_district: "dashboard",
  subdivision: "dashboard",
  circle: "dashboard",
  station: "dashboard",
  analyst: "query",
  admin: "evaluation",
};

export interface Navigation {
  roleClass: RoleClass;
  allowed: readonly RouteDef[];
  home: RouteId;
  bottom: readonly RouteDef[];
  /** items behind "More" (drawer); empty → no More tab */
  more: readonly RouteDef[];
  hasScope: boolean;
}

const byId = (id: RouteId) => ROUTES.find((r) => r.id === id)!;

export function navigationFor(user: Pick<SessionUser, "roles" | "scopePaths">): Navigation {
  const roleClass = roleClassOf(user.roles);
  const allowed = ALLOWED[roleClass].map(byId);
  const bottom = BOTTOM[roleClass].map(byId);
  const more = roleClass === "analyst" || roleClass === "admin" ? [] : allowed.filter((r) => !BOTTOM[roleClass].includes(r.id));
  return { roleClass, allowed, home: HOME[roleClass], bottom, more, hasScope: user.scopePaths.length > 0 };
}

/** `#/<route>` (or a sub-path such as `#/signoff/<app>/<outputId>`, SCR-010, and/or a query such as
 * `#/query?trace=<id>&source=<n>`, SCR-003) → RouteId; `#/`, empty or unknown → null
 * (the shell redirects to the role home). */
export function routeFromHash(hash: string): RouteId | null {
  const m = /^#\/([a-z-]+)(?:\/[^?#]*)?(?:\?[^#]*)?$/.exec(hash);
  if (!m) return null;
  return ROUTES.some((r) => r.id === m[1]) ? (m[1] as RouteId) : null;
}

export const hashOf = (id: RouteId) => `#/${id}`;
