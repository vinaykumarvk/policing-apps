/**
 * FR-016 platform-web browser scenarios (docs/spec/ap-kavach/lld/FR-016-tests.md): language switch,
 * keyboard, blocked storage, 320 px overflow, axe en + te — on 320x568, 360x640 and 1280x800.
 * Builds and previews apps/platform-web; the platform API is mocked in the browser (platform-fixtures.ts).
 * Run: npx playwright test --config=e2e/playwright.platform.config.ts
 */
import { defineConfig, devices } from "@playwright/test";

const platformPort = Number(process.env.PLATFORM_PREVIEW_PORT || 4176);
const baseURL = `http://127.0.0.1:${platformPort}`;
const testMatch = /platform-(language|a11y-smoke|login)\.spec\.ts/;

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 1,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: `npm --prefix ../apps/platform-web run build && npm --prefix ../apps/platform-web run preview -- --host 127.0.0.1 --port ${platformPort} --strictPort`,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 120000,
  },
  projects: [
    {
      name: "platform-320x568",
      testMatch,
      use: { ...devices["Desktop Chrome"], viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, baseURL },
    },
    {
      name: "platform-360x640",
      testMatch,
      use: { ...devices["Desktop Chrome"], viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, baseURL },
    },
    {
      name: "platform-1280x800",
      testMatch,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, baseURL },
    },
  ],
});
