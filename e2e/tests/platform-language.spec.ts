// FR-016 platform-web language scenarios (docs/spec/ap-kavach/lld/FR-016-tests.md TC-020..TC-022,
// TC-UI-001, TC-UI-002, TC-UI-004 platform shell, TC-UI-005; AT-FR016-01, AT-FR016-06, AT-FR016-07).
// Runs against a vite preview of apps/platform-web with the platform API mocked (platform-fixtures.ts).
import { expect, test, type Page } from "@playwright/test";
import { animationsSettled, mockPlatformApi } from "./platform-fixtures";

const TE_SIGN_IN = "సైన్ ఇన్";
const TE_SIGN_OUT = "సైన్ అవుట్";
const TE_APPS_HEADING = "మీ అప్లికేషన్‌లు";

async function noHorizontalOverflow(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(scrollWidth, `scrollWidth ${scrollWidth} > viewport ${innerWidth}`).toBeLessThanOrEqual(innerWidth);
}

function switcher(page: Page) {
  return page.locator(".lang-switcher__button").first();
}

test.describe("platform-web language switch (FR-016)", () => {
  test("TC-UI-001 / AT-FR016-01: login screen switches to Telugu without reload, persists, switches back", async ({ page }) => {
    await mockPlatformApi(page, { signedIn: false });
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 2, name: "Sign in" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");

    // Marker that survives only if the page is not reloaded.
    await page.evaluate(() => ((window as unknown as { __noReload: boolean }).__noReload = true));

    await switcher(page).click();
    await page.getByRole("menuitemradio", { name: "తెలుగు" }).click();

    await expect(page.getByRole("heading", { level: 2, name: TE_SIGN_IN })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "te");
    expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
    await expect(page.getByText("Authorised Kerala Police personnel only")).toHaveCount(0);

    await page.reload();
    await expect(page.getByRole("heading", { level: 2, name: TE_SIGN_IN })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "te");

    await switcher(page).click();
    await page.getByRole("menuitemradio", { name: "English" }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Sign in" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
  });

  test("TC-UI-001: signed-in shell switches to Telugu from the app bar", async ({ page }) => {
    await mockPlatformApi(page, { signedIn: true });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Your applications" })).toBeVisible();

    await page.locator(".app-bar .lang-switcher__button").click();
    await page.getByRole("menuitemradio", { name: "తెలుగు" }).click();

    await expect(page.getByRole("heading", { name: TE_APPS_HEADING })).toBeVisible();
    await expect(page.getByRole("button", { name: TE_SIGN_OUT })).toBeVisible();
    // FR-008 D-13 (AP profile): shell.title is "సమీకృత పోలీసింగ్ ప్లాట్‌ఫామ్" (LLD §11.4); was the Kerala title.
    await expect(page).toHaveTitle("సమీకృత పోలీసింగ్ ప్లాట్‌ఫామ్");
  });

  test("TC-020 / TC-021: menu semantics, own-script options with lang, focus returns to the button", async ({ page }) => {
    await mockPlatformApi(page, { signedIn: false });
    await page.goto("/");
    const button = switcher(page);
    await expect(button).toHaveAttribute("aria-haspopup", "menu");
    await expect(button).toHaveAttribute("aria-expanded", "false");

    await button.click();
    await expect(button).toHaveAttribute("aria-expanded", "true");
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    const options = menu.getByRole("menuitemradio");
    await expect(options).toHaveCount(2);
    await expect(options.nth(0)).toHaveAttribute("lang", "en");
    await expect(options.nth(0)).toHaveAttribute("aria-checked", "true");
    await expect(options.nth(1)).toHaveAttribute("lang", "te");
    await expect(options.nth(1)).toHaveAttribute("aria-checked", "false");
    await expect(options.nth(1)).toHaveText("తెలుగు");

    await options.nth(1).click();
    await expect(button).toHaveAttribute("aria-expanded", "false");
    await expect(button).toBeFocused();
    await expect(page.getByRole("menu")).toHaveCount(0);
  });

  test("TC-022: keyboard — ArrowDown opens on the checked item, ArrowDown moves, Enter chooses; Esc closes", async ({ page }) => {
    await mockPlatformApi(page, { signedIn: false });
    await page.goto("/");
    const button = switcher(page);
    await button.focus();

    await page.keyboard.press("ArrowDown");
    const options = page.getByRole("menuitemradio");
    await expect(options.nth(0)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(options.nth(1)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("lang", "te");
    await expect(button).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await expect(options.nth(1)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(button).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("lang", "te");
  });

  test("TC-UI-002 / AT-FR016-01: switcher and options are at least 44x44 px", async ({ page }) => {
    await mockPlatformApi(page, { signedIn: true });
    await page.goto("/");
    const button = page.locator(".app-bar .lang-switcher__button");
    await animationsSettled(page);
    const box = await button.boundingBox();
    expect(box && box.width >= 44 && box.height >= 44, JSON.stringify(box)).toBe(true);
    await button.click();
    await animationsSettled(page);
    for (const option of await page.getByRole("menuitemradio").all()) {
      const optionBox = await option.boundingBox();
      expect(optionBox && optionBox.height >= 44, JSON.stringify(optionBox)).toBe(true);
    }
  });

  test("TC-UI-004 / AT-FR016-06: Telugu login and shell have no horizontal scroll", async ({ page }) => {
    await page.addInitScript(() => window.localStorage.setItem("platform_lang", "te"));
    await mockPlatformApi(page, { signedIn: false });
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 2, name: TE_SIGN_IN })).toBeVisible();
    await noHorizontalOverflow(page);

    await page.unrouteAll();
    await mockPlatformApi(page, { signedIn: true });
    await page.reload();
    await expect(page.getByRole("heading", { name: TE_APPS_HEADING })).toBeVisible();
    await noHorizontalOverflow(page);
  });

  test("TC-017 / AT-FR016-07: a bad stored value falls back to English", async ({ page }) => {
    await page.addInitScript(() => window.localStorage.setItem("platform_lang", "xx"));
    await mockPlatformApi(page, { signedIn: false });
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByRole("heading", { level: 2, name: "Sign in" })).toBeVisible();
  });
});

test.describe("blocked storage (TC-UI-005 / AT-FR016-07)", () => {
  test("Telugu applies for the session without an error", async ({ page }) => {
    await page.addInitScript(() => {
      const blocked = () => {
        throw new DOMException("The operation is insecure.", "SecurityError");
      };
      Object.defineProperty(window, "localStorage", { configurable: true, get: blocked });
    });
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await mockPlatformApi(page, { signedIn: false });
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 2, name: "Sign in" })).toBeVisible();

    await switcher(page).click();
    await page.getByRole("menuitemradio", { name: "తెలుగు" }).click();
    await expect(page.getByRole("heading", { level: 2, name: TE_SIGN_IN })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "te");
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });
});
