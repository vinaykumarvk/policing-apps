// Synthetic platform-api responses for platform-web browser tests (FR-016). No real users or secrets.
import type { Page } from "@playwright/test";

export const sessionUser = { username: "admin", display_name: "Platform Admin", persona: "platform_admin" };

const me = {
  schema_version: "platform.claims.v1",
  claim_version: 1,
  source_version: "idp-seed-v1",
  subject: {
    user_id: "user-admin-001",
    persona: "platform_admin",
    display_name: "Platform Admin",
    tenant_id: "state-police",
    org_id: "state-hq",
  },
  modules: ["dopams", "iqw", "forensic"],
  domain_permissions: [
    { domain: "dopams", permissions: ["case:read"] },
    { domain: "platform", permissions: ["user:manage"] },
  ],
  mfa_verified: true,
  expires_at: "2026-07-01T19:30:00Z",
};

function app(id: string, label: string, state: "pilot" | "planned" | "blocked", launchUrl?: string) {
  return {
    id,
    label,
    module: id,
    domain: id,
    state,
    launch_url: launchUrl,
    description: `${label} module`,
    status_reason_code: state === "pilot" ? "PILOT_DOMAIN_GATE_PASSED" : "APP_NOT_LAUNCHABLE",
    launch_block_reason: state === "pilot" ? undefined : "NO_ENTITLEMENT_REQUEST",
    entitlement: {
      allowed: state === "pilot",
      reason: state === "pilot" ? "ALLOW" : "ENTITLEMENT_DENIED",
      policy_version: "platform.entitlements.v1",
    },
    platform_claim_gate: {
      domain: id,
      status: state === "pilot" ? "passed" : "pending",
      server_side_enforced: state === "pilot",
      evidence_ref: `P7-${id}-evidence`,
      checked_at: "2026-07-02T00:00:00Z",
      reason_code: state === "pilot" ? "SERVER_SIDE_PLATFORM_CLAIMS_ENFORCED" : "SERVER_SIDE_PLATFORM_CLAIMS_PENDING",
    },
  };
}

const apps = [
  app("dopams", "DOPAMS", "pilot", "/domains/dopams"),
  app("iqw", "IQW Intake", "pilot", "/domains/iqw"),
  app("forensic", "Forensic Lab", "planned"),
  app("knowledge", "Knowledge Search", "blocked"),
];

const registry = {
  registry_version: "platform.app_registry.v1",
  pagination: { limit: 100, offset: 0, total: apps.length, next_offset: null },
  apps,
};

const users = [
  { userId: "u-1", username: "admin", displayName: "Platform Admin", persona: "platform_admin", orgId: "state-hq", status: "active" },
  { userId: "u-2", username: "forensic.analyst", displayName: "Forensic Analyst", persona: "forensic_analyst", orgId: "fsl-hq", status: "disabled" },
];

/** Routes every platform-api call the shell makes. `signedIn` decides login screen vs shell. */
export async function mockPlatformApi(page: Page, { signedIn }: { signedIn: boolean }): Promise<void> {
  await page.route("**/api/v1/platform/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith("/auth/session")) {
      return route.fulfill({ json: signedIn ? { authenticated: true, user: sessionUser } : { authenticated: false } });
    }
    if (path.endsWith("/auth/config")) return route.fulfill({ json: { password_only_login: false } });
    if (path.endsWith("/me")) return route.fulfill({ json: me });
    if (path.endsWith("/apps")) return route.fulfill({ json: registry });
    if (path.endsWith("/admin/users/role-templates")) {
      return route.fulfill({ json: { templates: [{ id: "io", label: "Investigating Officer" }] } });
    }
    if (path.endsWith("/admin/users")) return route.fulfill({ json: { users } });
    return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
  });
}

/** Waits until entry/menu animations have finished, so measurements and contrast see the final state. */
export async function animationsSettled(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        // Infinite animations (spinners) never finish; a cancelled one (element removed) is settled too.
        .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
}
