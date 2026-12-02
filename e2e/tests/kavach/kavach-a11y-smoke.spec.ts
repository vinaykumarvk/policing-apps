// TS-UI-A11Y-01 / FR-016 TC-UI-006 (kavach-ui shell part, NFR-6): axe WCAG 2 A/AA scan of the kavach-ui shell in
// English and Telugu — SsoGate (exchanging + failed), the signed-in shell (officer, analyst), the open language menu,
// the "More" drawer (< 48rem), the permission notice and the session-ended notice. 0 serious/critical violations.
// Runs in e2e/playwright.a11y.config.ts (projects kavach-a11y, kavach-a11y-mobile) and the kavach config.
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { DLG_TOKEN, LAUNCH_TOKEN, LOCALES, PERSONAS, animationsSettled, mockKavachApi } from "./kavach-fixtures";

async function blockingViolations(page: Page): Promise<string[]> {
  await animationsSettled(page);
  const scan = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  return scan.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id} (${v.impact}) on ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

const launch = `/kavach/#sso=${LAUNCH_TOKEN}&dlg=${DLG_TOKEN}`;

for (const lang of ["en", "te"] as const) {
  const L = LOCALES[lang];
  test.describe(`kavach-ui axe (${lang})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((value) => {
        try {
          window.localStorage.setItem("kavach_lang", value);
        } catch {
          /* storage unavailable: default language */
        }
      }, lang);
    });

    test(`SsoGate exchanging and failed have no serious or critical violations (${lang})`, async ({ page }) => {
      await mockKavachApi(page, { ssoDelayMs: 1500, ssoError: { status: 401, code: "PLATFORM_SSO_TOKEN_INVALID" } });
      await page.goto(launch);
      await expect(page.getByRole("status")).toContainText(L["sso.exchanging_title"]);
      expect(await blockingViolations(page)).toEqual([]);
      await expect(page.getByRole("heading", { level: 1, name: L["sso.failed_title"] })).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
    });

    test(`officer shell, language menu and More drawer have no serious or critical violations (${lang})`, async ({ page }) => {
      await mockKavachApi(page, { persona: PERSONAS.spGuntur });
      await page.goto(launch);
      await expect(page.getByRole("heading", { level: 1, name: L["nav.dashboard"] })).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
      expect(await blockingViolations(page)).toEqual([]);

      await page.locator(".lang-switcher__button").click();
      await expect(page.getByRole("menu")).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
      await page.keyboard.press("Escape");

      const more = page.locator(".kv-bottomnav button.kv-nav__link");
      if (await more.isVisible()) {
        await more.click();
        await expect(page.getByRole("dialog")).toBeVisible();
        expect(await blockingViolations(page)).toEqual([]);
      }
    });

    test(`analyst permission notice and the session-ended notice have no serious or critical violations (${lang})`, async ({ page }) => {
      const api = await mockKavachApi(page, { persona: PERSONAS.analyst });
      await page.goto(launch);
      await expect(page.getByRole("heading", { level: 1, name: L["nav.query"] })).toBeVisible();
      await page.evaluate(() => {
        window.location.hash = "#/dashboard";
      });
      await expect(page.getByRole("heading", { level: 1, name: L["common.no_access_title"] })).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
      api.revoke();
      await page.evaluate(() => {
        window.location.hash = "#/query";
      });
      await expect(page.getByRole("heading", { level: 1, name: L["common.session_expired_title"] })).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
    });
  });
}
