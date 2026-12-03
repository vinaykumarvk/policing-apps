/**
 * TE-PLAYWRIGHT-KAVACH (contracts/testing-contract.yaml e2e_config): kavach-ui browser suites on the three contract
 * projects mobile-en 360x800, mobile-te 360x800, desktop-en 1280x800. Builds apps/kavach-ui (base /kavach/) and serves
 * it with `vite preview`; the same-origin kavach-api (/kavach/api/*) is mocked in the browser per test
 * (tests/kavach/kavach-fixtures.ts) — no backend, database or secret.
 * Run: npx playwright test --config=e2e/playwright.kavach.config.ts [shell]
 * Port (env): KAVACH_UI_PREVIEW_PORT, default 56921.
 */
import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.KAVACH_UI_PREVIEW_PORT || 56921);
const baseURL = `http://127.0.0.1:${port}`;
const testMatch = /kavach\/.*\.spec\.ts/;

export default defineConfig({
  testDir: "./tests",
  testMatch,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 2,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: { baseURL, trace: "retain-on-failure", screenshot: "only-on-failure" },
  webServer: {
    command: `npm --prefix ../apps/kavach-ui run build && npm --prefix ../apps/kavach-ui run preview -- --host 127.0.0.1 --port ${port} --strictPort`,
    url: `${baseURL}/kavach/`,
    reuseExistingServer: !process.env.CI,
    timeout: 180000,
  },
  projects: [
    {
      name: "mobile-en",
      use: { ...devices["Desktop Chrome"], viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, locale: "en-IN" },
    },
    {
      name: "mobile-te",
      use: { ...devices["Desktop Chrome"], viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, locale: "te-IN" },
    },
    {
      name: "desktop-en",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, locale: "en-IN" },
    },
  ],
});
