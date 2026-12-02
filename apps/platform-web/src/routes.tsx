import { useTranslation } from "react-i18next";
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
