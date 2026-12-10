/**
 * ADR-006 Phase 2 (P2-06) one-URL journey against a RUNNING local stack (tests/one-url/one-url.spec.ts): one sign-in
 * at the edge, the four domains opened from their tiles on the same host, logout ending access on every mount.
 * Nothing is mocked: the stack comes from deploy/docker-compose/one-url-up.sh, which prints EDGE_URL.
 *   EDGE_URL=https://localhost:9443 ONE_URL_USER=... ONE_URL_PASSWORD=... ONE_URL_OTP=... \
 *     npx playwright test -c playwright.one-url.config.ts        (from e2e/)
 * The local edge uses the self-signed certificate of deploy/tls/make-dev-cert.sh, hence ignoreHTTPSErrors.
 */
import { defineConfig, devices } from "@playwright/test";

const edge = (process.env.EDGE_URL || "https://localhost:9443").replace(/\/+$/, "");

export default defineConfig({
  testDir: "./tests",
  testMatch: /one-url\/one-url\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 30_000 },
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: edge,
    ignoreHTTPSErrors: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    navigationTimeout: 60_000,
    actionTimeout: 30_000,
  },
  projects: [
    {
      name: "desktop-1280x800",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, locale: "en-IN" },
    },
  ],
});
