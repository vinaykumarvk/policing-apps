// TS-UI-A11Y-01 / FR-016 TC-UI-006 (platform-web part, NFR-6): axe WCAG 2 A/AA scan of the platform-web
// login screen and signed-in shell in English and Telugu, including the open language menu.
// 0 serious/critical violations allowed.
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { animationsSettled, mockPlatformApi } from "./platform-fixtures";

async function blockingViolations(page: Page) {
  await animationsSettled(page);
  const scan = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  return scan.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id} (${v.impact}) on ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

for (const lang of ["en", "te"] as const) {
  test.describe(`platform-web axe (${lang})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((value) => {
        try {
          window.localStorage.setItem("platform_lang", value);
        } catch {
          /* storage unavailable: default language */
        }
      }, lang);
    });

    test(`login screen has no serious or critical WCAG A/AA violations (${lang})`, async ({ page }) => {
      await mockPlatformApi(page, { signedIn: false });
      await page.goto("/");
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
      expect(await blockingViolations(page)).toEqual([]);

      await page.locator(".lang-switcher__button").first().click();
      await expect(page.getByRole("menu")).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
    });

    test(`signed-in shell has no serious or critical WCAG A/AA violations (${lang})`, async ({ page }) => {
      await mockPlatformApi(page, { signedIn: true });
      await page.goto("/");
      await expect(page.locator("#launcher-heading")).toBeVisible();
      await expect(page.locator(".users-table tbody tr").first()).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
    });

    test(`entry screen supports keyboard focus progression (${lang})`, async ({ page }) => {
      await mockPlatformApi(page, { signedIn: false });
      await page.goto("/");
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await page.keyboard.press("Tab");
      const tag = await page.evaluate(() => document.activeElement?.tagName ?? null);
      expect(tag).not.toBe("BODY");
    });
  });
}
