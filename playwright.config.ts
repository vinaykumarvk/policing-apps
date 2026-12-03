/**
 * Root Playwright config — exists so that `npx playwright test e2e/tests/platform-posting-editor.spec.ts` (AP KAVACH
 * P07-X4, TS-FR008-E2E-01) runs from the repo root without --config. It matches ONLY the posting-editor spec and the
 * self-contained FR-015 WP-5 step-up spec (P06-X3: `npx playwright test e2e/tests --grep 'step-up'`, which mocks its
 * own hosts and needs no server); every other suite keeps its own config under e2e/.
 * Builds and previews apps/platform-web; the platform API is mocked in the browser (platform-posting-fixtures.ts).
 * Viewports per FR-008-tests.md: 360x640 and 1280x800.
 */
import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PLATFORM_PREVIEW_PORT || 56777);
const baseURL = `http://127.0.0.1:${port}`;
const testMatch = /platform-posting-editor\.spec\.ts$/;
const stepUpMatch = /stepup-publish\.spec\.ts$/;
// AP KAVACH P12 (AM-P05-M2): self-contained cookie-only session spec (builds the domain UIs itself; no server needed).
const cookieOnlyMatch = /session-cookie-only\.spec\.ts$/;
// AP KAVACH P12 (TS-FR012-E2E-01 forensic part): self-contained forensic legal-mapping sign-off spec (builds forensic-ui).
const forensicSignoffMatch = /forensic-legal-mapping-signoff\.spec\.ts$/;
// AP KAVACH P12 (AT-FR012-E07 / E08): self-contained DOPAMS escalation and Social Media legal-mapping sign-off specs.
const dopamsSignoffMatch = /dopams-escalation-signoff\.spec\.ts$/;
const smSignoffMatch = /social-media-legal-mapping-signoff\.spec\.ts$/;

export default defineConfig({
  testDir: "./e2e/tests",
  testMatch: [testMatch, stepUpMatch, cookieOnlyMatch, forensicSignoffMatch, dopamsSignoffMatch, smSignoffMatch],
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 2,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: `npm --prefix apps/platform-web run build && npm --prefix apps/platform-web run preview -- --host 127.0.0.1 --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120000,
  },
  projects: [
    {
      name: "posting-360x640",
      testMatch,
      use: { ...devices["Desktop Chrome"], viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, baseURL },
    },
    {
      name: "posting-1280x800",
      testMatch,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, baseURL },
    },
    {
      name: "session-cookie-only",
      testMatch: cookieOnlyMatch,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "forensic-legal-mapping-signoff",
      testMatch: forensicSignoffMatch,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "dopams-escalation-signoff",
      testMatch: dopamsSignoffMatch,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "social-media-legal-mapping-signoff",
      testMatch: smSignoffMatch,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "stepup",
      testMatch: stepUpMatch,
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
