/**
 * ADR-006 P1-07 platform-only sign-in for dopams-ui, forensic-ui and social-media-ui (tests/domain-login.spec.ts):
 * TOKEN_MISSING redirect with return_to, one silent refresh + one retry on TOKEN_EXPIRED, second expiry redirect,
 * platform logout, no password field — at 360x640 and 1280x800.
 * Each UI is built with VITE_API_BASE_URL = its own preview origin (every domain API call is same-origin and mocked
 * in the browser) and VITE_PLATFORM_WEB_URL / VITE_PLATFORM_API_URL = synthetic platform origins, also mocked in the
 * browser. No backend, database, token or secret is used. Runnable against a built stack; not run by the oracle.
 * Run: npx playwright test --config=e2e/playwright.domain-login.config.ts
 * Ports (env): DOPAMS_UI_PREVIEW_PORT 56571, FORENSIC_UI_PREVIEW_PORT 56572, SM_UI_PREVIEW_PORT 56573.
 */
import { defineConfig, devices } from "@playwright/test";

export const DOMAIN_UIS = [
  { slug: "dopams", dir: "dopams-ui", port: Number(process.env.DOPAMS_UI_PREVIEW_PORT || 56571) },
  { slug: "forensic", dir: "forensic-ui", port: Number(process.env.FORENSIC_UI_PREVIEW_PORT || 56572) },
  { slug: "social-media", dir: "social-media-ui", port: Number(process.env.SM_UI_PREVIEW_PORT || 56573) },
] as const;

/** Synthetic platform origins baked into the UI builds and answered by page.route in the spec. */
export const PLATFORM_WEB = "http://platform-web.test";
export const PLATFORM_API = "http://platform-api.test";

const origin = (port: number) => `http://127.0.0.1:${port}`;
const testMatch = /domain-login\.spec\.ts/;

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 1,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: { trace: "retain-on-failure", screenshot: "only-on-failure" },
  webServer: DOMAIN_UIS.map((ui) => ({
    command:
      `VITE_API_BASE_URL=${origin(ui.port)} VITE_PLATFORM_WEB_URL=${PLATFORM_WEB} VITE_PLATFORM_API_URL=${PLATFORM_API} ` +
      `npm --prefix ../apps/${ui.dir} run build && ` +
      `npm --prefix ../apps/${ui.dir} run preview -- --host 127.0.0.1 --port ${ui.port} --strictPort`,
    url: origin(ui.port),
    reuseExistingServer: !process.env.CI,
    timeout: 180000,
  })),
  projects: DOMAIN_UIS.flatMap((ui) => [
    {
      name: `${ui.slug}-360x640`,
      testMatch,
      metadata: { slug: ui.slug },
      use: { ...devices["Desktop Chrome"], viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, baseURL: origin(ui.port) },
    },
    {
      name: `${ui.slug}-1280x800`,
      testMatch,
      metadata: { slug: ui.slug },
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, baseURL: origin(ui.port) },
    },
  ]),
});
