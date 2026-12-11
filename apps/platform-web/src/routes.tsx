import { useTranslation } from "react-i18next";
import {
  ENTITY_REGISTRY_AUDIENCE,
  READ_MODELS_AUDIENCE,
  type WorkspaceAccess,
  type WorkspaceAudience,
} from "./entity-api";
import type { PlatformAppState, PlatformAppView } from "./platform-api";

export interface ShellRoute {
  id: string;
  /** i18n key of the visible label (FR-016). */
  labelKey: string;
  path: string;
}

export interface ModuleRouteRow {
  id: string;
  label: string;
  state: PlatformAppState;
  routePath: string | null;
  routeStatus: "active" | "unavailable";
  reasonCode: string;
}

export const SHELL_ROUTES: readonly ShellRoute[] = [
  { id: "launcher", labelKey: "shell.nav_apps", path: "#apps" },
  { id: "routes", labelKey: "shell.nav_routes", path: "#routes" },
  { id: "audit", labelKey: "shell.nav_audit", path: "#audit" },
];

/**
 * Workspace views (ADR-006 Phase 5, D-P5-5). Each needs a role on its audience: the navigation entry shows only when
 * the per-audience token exchange succeeds (403 AUDIENCE_NOT_ENTITLED hides it). Case360 (#cases/<caseId>) and
 * entity detail (#entities/<id>) are opened from these pages.
 */
export interface WorkspaceRoute extends ShellRoute {
  audience: WorkspaceAudience;
}

export const WORKSPACE_ROUTES: readonly WorkspaceRoute[] = [
  { id: "search", labelKey: "shell.nav_search", path: "#search", audience: READ_MODELS_AUDIENCE },
  { id: "entity-review", labelKey: "shell.nav_entity_review", path: "#entities/review", audience: ENTITY_REGISTRY_AUDIENCE },
];

/** The navigation entries for this user: the shell routes plus the workspace routes whose audience they hold. */
export function visibleShellRoutes(access: Partial<WorkspaceAccess> | null): ShellRoute[] {
  return [...SHELL_ROUTES, ...WORKSPACE_ROUTES.filter((route) => access?.[route.audience] === true)];
}

export type WorkspaceView =
  | { view: "search" }
  | { view: "case360"; caseId: string }
  | { view: "entity-review" }
  | { view: "entity"; entityId: string };

/** The audience a workspace view reads from. */
export function workspaceAudience(view: WorkspaceView): WorkspaceAudience {
  return view.view === "search" || view.view === "case360" ? READ_MODELS_AUDIENCE : ENTITY_REGISTRY_AUDIENCE;
}

function decodeSegment(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    return decoded.length > 0 && decoded.length <= 200 ? decoded : null;
  } catch {
    return null;
  }
}

/** "#search" | "#cases/<caseId>" | "#entities/review" | "#entities/<id>" → the view; anything else → null (dashboard). */
export function parseWorkspaceHash(hash: string): WorkspaceView | null {
  const raw = (hash.startsWith("#") ? hash.slice(1) : hash).replace(/^\//, "").split("?")[0];
  if (raw === "search") return { view: "search" };
  if (raw === "entities/review") return { view: "entity-review" };
  const caseMatch = /^cases\/(.+)$/.exec(raw);
  if (caseMatch) {
    const caseId = decodeSegment(caseMatch[1]);
    return caseId ? { view: "case360", caseId } : null;
  }
  const entityMatch = /^entities\/([^/]+)$/.exec(raw);
  if (entityMatch) {
    const entityId = decodeSegment(entityMatch[1]);
    return entityId ? { view: "entity", entityId } : null;
  }
  return null;
}

export function moduleRouteRowsFromRegistry(apps: readonly PlatformAppView[]): ModuleRouteRow[] {
  return apps.map((app) => {
    const inactiveState = app.state === "planned" || app.state === "blocked";
    const routePath = inactiveState ? null : app.launch_url ?? null;
    return {
      id: app.id,
      label: app.label,
      state: app.state,
      routePath,
      routeStatus: routePath ? "active" : "unavailable",
      reasonCode: routePath ? app.platform_claim_gate.reason_code : app.launch_block_reason ?? app.status_reason_code,
    };
  });
}

export function RouteTable({ apps }: { apps: readonly PlatformAppView[] }): JSX.Element {
  const { t } = useTranslation();
  const rows = moduleRouteRowsFromRegistry(apps);

  return (
    <section className="surface-band" id="routes" aria-labelledby="route-table-heading">
      <div className="surface-inner">
        <div className="section-heading">
          <p className="eyebrow">{t("shell.route_table")}</p>
          <h2 id="route-table-heading">{t("shell.module_availability")}</h2>
        </div>
        <div className="route-table-wrap">
          <table className="route-table">
            <thead>
              <tr>
                <th scope="col">{t("shell.col_module")}</th>
                <th scope="col">{t("shell.col_state")}</th>
                <th scope="col">{t("shell.col_route")}</th>
                <th scope="col">{t("shell.col_decision")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} data-state={row.state}>
                  <th scope="row" data-label={t("shell.col_module")}>
                    {row.label}
                  </th>
                  <td data-label={t("shell.col_state")}>
                    <span className="route-state" data-state={row.state}>
                      {t(STATE_LABEL_KEYS[row.state])}
                    </span>
                  </td>
                  <td data-label={t("shell.col_route")}>
                    {row.routePath ? (
                      <a href={row.routePath} className="table-link">
                        {row.routePath}
                      </a>
                    ) : (
                      <span className="muted">{t("shell.no_active_route")}</span>
                    )}
                  </td>
                  <td data-label={t("shell.col_decision")}>
                    <code>{row.reasonCode}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

/** i18n keys of the registry states (shared with AppLauncher). */
export const STATE_LABEL_KEYS: Record<PlatformAppState, string> = {
  available: "common.state_available",
  pilot: "common.state_pilot",
  planned: "common.state_planned",
  blocked: "common.state_blocked",
};
