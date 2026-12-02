// FR-015 WP-5 forensic report-publish step-up across forensic-ui and platform-web — TC-UI-007 (publish without
// step-up → dialog → platform reverify → back to the report → second Publish succeeds) and TC-UI-009 (axe on the
// reverify dialog), at 360x640 and 1280x800, plus the Telugu dialog and the next allow-list in the browser (TC-060).
//
// Self-contained (runs with or without a Playwright config: `npx playwright test e2e/tests --grep 'step-up'`): both
// UIs are built once into a temporary directory and served in the browser from two synthetic origins; every API
// response is synthetic and the TOTP code is a fixed string accepted by the mock. No backend, database or secret.
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "../..");
const FORENSIC = "http://forensic.test";
const PLATFORM = "http://platform.test";
const REPORT_ID = "6f1c2a8e-4b7d-4c1e-9a55-0d3e2f1b7c90";
const STEP_UP_PATH = "/domains/forensic?stepup=report_publish";
const REVERIFY_URL = `/?reverify=1&next=${encodeURIComponent(STEP_UP_PATH)}`;
const TEST_CODE = "246810"; // synthetic: the mock accepts exactly this string

const EN = {
  stepupTitle: "Authenticator check needed",
  stepupContinue: "Continue to the platform",
  reverifyTitle: "Confirm it's you",
  reverifyConfirm: "Confirm",
  cancel: "Cancel",
  transitionSubmit: "Execute",
  transitionSuccess: "Transition executed successfully",
  loginFailed: "Invalid username, password, or authenticator code.",
};
const TE_REVERIFY_TITLE = "ఇది మీరేనని నిర్ధారించండి";

let buildRoot = "";
let forensicDist = "";
let platformDist = "";

test.beforeAll(async () => {
  test.setTimeout(300_000);
  buildRoot = mkdtempSync(join(tmpdir(), "p06-stepup-e2e-"));
  forensicDist = join(buildRoot, "forensic-ui");
  platformDist = join(buildRoot, "platform-web");
  execSync(`npm --prefix apps/forensic-ui run build -- --outDir "${forensicDist}" --emptyOutDir`, {
    cwd: REPO_ROOT,
    env: { ...process.env, VITE_API_BASE_URL: FORENSIC },
    stdio: "pipe",
  });
  execSync(`npm --prefix apps/platform-web run build -- --outDir "${platformDist}" --emptyOutDir`, {
    cwd: REPO_ROOT,
    env: { ...process.env, VITE_PLATFORM_API_BASE_URL: "" },
    stdio: "pipe",
  });
});

test.afterAll(() => {
  if (buildRoot) rmSync(buildRoot, { recursive: true, force: true });
});

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

/** Serves a built SPA: existing files as-is, everything else falls back to index.html. */
function serveStatic(route: Route, dist: string, pathname: string) {
  const candidate = join(dist, decodeURIComponent(pathname));
  const file = candidate.startsWith(dist) && existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(dist, "index.html");
  return route.fulfill({
    status: 200,
    headers: { "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream" },
    body: readFileSync(file),
  });
}

interface FlowState {
  stepUpLaunches: string[];
  reverifyBodies: unknown[];
  reverified: boolean;
  steppedUp: boolean;
  transitionStatuses: number[];
  published: boolean;
}

const supervisor = {
  user_id: "8b0a3c2e-1f4d-4e6a-9c7b-2d5e6f708192",
  username: "supervisor1",
  full_name: "Lab Supervisor",
  user_type: "OFFICER",
  email: "supervisor@example.test",
  phone: "",
  is_active: true,
  roles: ["SUPERVISOR"],
};

function report(state: FlowState) {
  return {
    report_id: REPORT_ID,
    case_id: "1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    title: "Handset extraction report",
    report_type: "FORENSIC",
    template_id: null,
    content_jsonb: {},
    state_id: state.published ? "PUBLISHED" : "APPROVED",
    version_number: 1,
    supersedes_id: null,
    created_by: "examiner1",
    approved_by: "supervisor1",
    published_at: null,
    row_version: 1,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
  };
}

/** forensic-ui origin + its API (VITE_API_BASE_URL = FORENSIC) and platform-web origin + platform-api, all mocked. */
async function mockWorld(page: Page, opts: { platformLang?: "te" } = {}): Promise<FlowState> {
  const state: FlowState = { stepUpLaunches: [], reverifyBodies: [], reverified: false, steppedUp: false, transitionStatuses: [], published: false };

  // Lowest priority: nothing leaves the test (fonts, analytics, any other host).
  await page.route("**/*", (route) => route.abort());

  await page.route(`${FORENSIC}/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (!path.startsWith("/api/")) return serveStatic(route, forensicDist, path === "/" ? "/index.html" : path);
    const method = route.request().method();
    if (path === "/api/v1/auth/config") return route.fulfill({ json: { directLogin: false, platformLoginUrl: `${PLATFORM}/` } });
    if (path === "/api/v1/auth/me") return route.fulfill({ json: { user: supervisor } });
    if (path === "/api/v1/auth/platform-sso") {
      const token = (route.request().postDataJSON() as { token?: string }).token;
      if (token === "launch-stepup") state.steppedUp = true; // the platform minted sa/at for this launch
      return route.fulfill({ json: { user: supervisor, token: "session-jwt" } });
    }
    if (path === `/api/v1/reports/${REPORT_ID}` && method === "GET") return route.fulfill({ json: { report: report(state) } });
    if (path === `/api/v1/reports/${REPORT_ID}/transitions`) {
      return route.fulfill({
        json: { transitions: state.published ? [] : [{ transitionId: "PUBLISH", toStateId: "PUBLISHED", label: "PUBLISH" }] },
      });
    }
    if (path === `/api/v1/reports/${REPORT_ID}/transition` && method === "POST") {
      if (!state.steppedUp) {
        state.transitionStatuses.push(403);
        return route.fulfill({
          status: 403,
          json: { error: "MFA_REQUIRED", message: "Confirm with your authenticator to publish.", statusCode: 403, details: { action: "report_publish" } },
        });
      }
      state.steppedUp = false; // single use
      state.published = true;
      state.transitionStatuses.push(200);
      return route.fulfill({ json: { success: true, newStateId: "PUBLISHED" } });
    }
    if (path.endsWith("/notes")) return route.fulfill({ json: { notes: [] } });
    if (path.endsWith("/activity")) return route.fulfill({ json: { events: [] } });
    return route.fulfill({ status: 404, json: { error: "NOT_FOUND", message: "x", statusCode: 404 } });
  });

  await page.route(`${PLATFORM}/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/domains/forensic") {
      state.stepUpLaunches.push(url.search);
      // API-PLAT-018: stale TOTP → re-verify page first; after a reverify → launch back with a step-up token.
      // (The real 302 is asserted in apps/platform-api reverify.test.ts; Chromium does not route the follow-up of a
      // synthetic 3xx, so the mock redirects with location.replace, which keeps the same history semantics.)
      const location = state.reverified ? `${FORENSIC}/#sso=launch-stepup` : REVERIFY_URL;
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        body: `<!doctype html><title>redirect</title><script>location.replace(${JSON.stringify(location)})</script>`,
      });
    }
    if (path === "/api/v1/platform/auth/reverify") {
      const body = route.request().postDataJSON() as { totp?: string };
      state.reverifyBodies.push(body);
      if (body.totp !== TEST_CODE) return route.fulfill({ status: 401, json: { error: { code: "LOGIN_FAILED" } } });
      state.reverified = true;
      return route.fulfill({ json: { ok: true, mfa_at: new Date().toISOString() } });
    }
    if (path === "/api/v1/platform/auth/session") {
      return route.fulfill({ json: { authenticated: true, user: { username: "supervisor1", display_name: "Lab Supervisor", persona: "forensic_analyst" } } });
    }
    if (path.startsWith("/api/")) return route.fulfill({ status: 503, json: { error: { code: "PLATFORM_API_UNAVAILABLE" } } });
    return serveStatic(route, platformDist, path === "/" ? "/index.html" : path);
  });

  if (opts.platformLang) {
    await page.addInitScript((lang) => {
      if (location.origin === "http://platform.test") {
        try {
          localStorage.setItem("platform_lang", lang);
        } catch {
          /* storage blocked */
        }
      }
    }, opts.platformLang);
  }
  return state;
}

async function blockingViolations(page: Page) {
  const scan = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  return scan.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id} (${v.impact}) on ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

async function openReportSignedIn(page: Page) {
  await page.goto(`${FORENSIC}/#sso=launch-initial`);
  await expect(page.locator(".app-shell, main, #root > *").first()).toBeVisible();
  await page.goto(`${FORENSIC}/#/reports/${REPORT_ID}`);
  await expect(page.getByRole("heading", { level: 1, name: "Handset extraction report" })).toBeVisible();
}

async function pressPublish(page: Page) {
  await page.locator("#transition-select").selectOption("PUBLISH");
  await page.getByRole("button", { name: EN.transitionSubmit }).click();
}

for (const viewport of [
  { width: 360, height: 640, label: "360x640", mobile: true },
  { width: 1280, height: 800, label: "1280x800", mobile: false },
]) {
  test.describe(`step-up publish ${viewport.label}`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test(`TC-UI-007 / TC-UI-009 step-up: publish → dialog → platform reverify → back to the report → publish succeeds (${viewport.label})`, async ({ page }) => {
      const state = await mockWorld(page);
      await openReportSignedIn(page);

      // 1. Publish without a step-up → forensic ConfirmDialog stepup.*
      await pressPublish(page);
      const stepupDialog = page.getByRole("dialog", { name: EN.stepupTitle });
      await expect(stepupDialog).toBeVisible();
      expect(state.transitionStatuses).toEqual([403]);
      if (viewport.mobile) {
        const box = (await stepupDialog.boundingBox())!;
        expect(Math.round(box.y + box.height)).toBeGreaterThanOrEqual(viewport.height - 1); // bottom sheet
        expect(Math.round(box.width)).toBe(viewport.width);
      }

      // 2. Continue → platform step-up launch → stale TOTP → platform ReverifyDialog
      await stepupDialog.getByRole("button", { name: EN.stepupContinue }).click();
      await page.waitForURL(`${PLATFORM}${REVERIFY_URL}`);
      expect(state.stepUpLaunches).toEqual(["?stepup=report_publish"]);
      const reverifyDialog = page.getByRole("dialog", { name: EN.reverifyTitle });
      await expect(reverifyDialog).toBeVisible();
      const input = reverifyDialog.getByLabel("Authenticator Code", { exact: false });
      await expect(input).toHaveAttribute("inputmode", "numeric");
      await expect(input).toHaveAttribute("autocomplete", "one-time-code");
      expect(await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
      const confirm = reverifyDialog.getByRole("button", { name: EN.reverifyConfirm });
      const cancel = reverifyDialog.getByRole("button", { name: EN.cancel });
      for (const button of [confirm, cancel]) {
        const box = (await button.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(viewport.mobile ? 47.5 : 43.5);
      }
      const sheet = (await reverifyDialog.boundingBox())!;
      if (viewport.mobile) {
        expect(Math.round(sheet.y + sheet.height)).toBeGreaterThanOrEqual(viewport.height - 1); // bottom sheet < 48rem
        expect(Math.round(sheet.width)).toBe(viewport.width);
      } else {
        expect(sheet.width).toBeLessThanOrEqual(576.5); // min(100%, 36rem)
        expect(Math.abs(sheet.x + sheet.width / 2 - viewport.width / 2)).toBeLessThan(2); // centred
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(await blockingViolations(page)).toEqual([]); // TC-UI-009

      // Wrong code → errors.login_failed, still on the platform
      await input.fill("000000");
      await confirm.click();
      await expect(reverifyDialog.getByRole("alert")).toHaveText(EN.loginFailed);
      expect(page.url()).toBe(`${PLATFORM}${REVERIFY_URL}`);

      // 3. Right code → next (allow-listed step-up launch) → back to forensic with a step-up launch token
      await input.fill(TEST_CODE);
      await confirm.click();
      await page.waitForURL(new RegExp(`^${FORENSIC.replace(/\./g, "\\.")}/#/reports/${REPORT_ID}$`));
      expect(state.reverifyBodies.at(-1)).toEqual({ totp: TEST_CODE, action: "report_publish" });
      expect(state.stepUpLaunches).toEqual(["?stepup=report_publish", "?stepup=report_publish"]);
      await expect(page.getByRole("heading", { level: 1, name: "Handset extraction report" })).toBeVisible();

      // 4. The user presses Publish again (no automatic replay) → 200 PUBLISHED
      expect(state.transitionStatuses).toEqual([403]);
      await pressPublish(page);
      await expect(page.getByText(EN.transitionSuccess)).toBeVisible();
      expect(state.transitionStatuses).toEqual([403, 200]);
    });
  });
}

test.describe("step-up reverify dialog variants", () => {
  test.use({ viewport: { width: 360, height: 640 } });

  test("step-up reverify dialog in Telugu, axe clean (TC-UI-009 te)", async ({ page }) => {
    await mockWorld(page, { platformLang: "te" });
    await page.goto(`${PLATFORM}${REVERIFY_URL}`);
    const dialog = page.getByRole("dialog", { name: TE_REVERIFY_TITLE });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toContainText(EN.reverifyTitle);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await blockingViolations(page)).toEqual([]);
  });

  test("step-up reverify: a next outside the allow-list is never followed (TC-060 in the browser); Cancel closes", async ({ page }) => {
    const state = await mockWorld(page);
    await page.goto(`${PLATFORM}/?reverify=1&next=${encodeURIComponent("https://evil.example/domains/forensic?stepup=report_publish")}`);
    const dialog = page.getByRole("dialog", { name: EN.reverifyTitle });
    await dialog.getByLabel("Authenticator Code", { exact: false }).fill(TEST_CODE);
    await dialog.getByRole("button", { name: EN.reverifyConfirm }).click();
    await page.waitForURL(`${PLATFORM}/`);
    expect(state.reverified).toBe(true);
    expect(state.stepUpLaunches).toEqual([]);

    await page.goto(`${PLATFORM}${REVERIFY_URL}`);
    await page.getByRole("dialog", { name: EN.reverifyTitle }).getByRole("button", { name: EN.cancel }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(new URL(page.url()).search).toBe("");
  });

  test("step-up reverify: Confirm is disabled while offline", async ({ page, context }) => {
    await mockWorld(page);
    await page.goto(`${PLATFORM}${REVERIFY_URL}`);
    const dialog = page.getByRole("dialog", { name: EN.reverifyTitle });
    await dialog.getByLabel("Authenticator Code", { exact: false }).fill(TEST_CODE);
    await context.setOffline(true);
    await expect(dialog.getByRole("button", { name: EN.reverifyConfirm })).toBeDisabled();
    await expect(dialog.getByRole("status")).toBeVisible();
    await context.setOffline(false);
    await expect(dialog.getByRole("button", { name: EN.reverifyConfirm })).toBeEnabled();
  });
});
