// FR-015 TC-UI-005 / AT-FR015-E03 (WP-3, AC-015-2): platform sign-in always requires the authenticator code.
// Password only is blocked with errors.login_fields_required and no request is sent; a valid code signs in.
// The TOTP input is numeric (inputmode=numeric, autocomplete=one-time-code) and >= 16 px (no iOS zoom).
import { expect, test } from "@playwright/test";
import { mockPlatformApi, sessionUser } from "./platform-fixtures";

const FIELDS_REQUIRED = {
  en: "Enter your username, password, and authenticator code.",
};

test.describe("platform sign-in is MFA-only (FR-015 WP-3)", () => {
  test("password without authenticator code is blocked; a valid code signs in", async ({ page }) => {
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem("platform_lang", "en");
      } catch {
        /* storage unavailable */
      }
    });
    await mockPlatformApi(page, { signedIn: false });
    const loginBodies: Array<Record<string, unknown>> = [];
    await page.route("**/api/v1/platform/auth/login", async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      loginBodies.push(body);
      if (!body.totp) {
        return route.fulfill({ status: 400, json: { error: { code: "LOGIN_FIELDS_REQUIRED" } } });
      }
      return route.fulfill({ json: { ok: true, user: sessionUser } });
    });

    await page.goto("/");
    const totp = page.locator("#login-totp");
    await expect(totp).toBeVisible();
    await expect(totp).toHaveAttribute("inputmode", "numeric");
    await expect(totp).toHaveAttribute("autocomplete", "one-time-code");
    await expect(totp).toHaveAttribute("maxlength", "6");
    const fontPx = await totp.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(fontPx).toBeGreaterThanOrEqual(16);

    await page.locator("#login-username").fill("admin");
    await page.locator("#login-password").fill("correct horse battery staple");
    await page.locator(".gov-login-card button[type=submit]").click();
    await expect(page.getByRole("alert")).toHaveText(FIELDS_REQUIRED.en);
    expect(loginBodies).toHaveLength(0);
    // Still on the sign-in screen: no session.
    await expect(totp).toBeVisible();

    await totp.fill("123456");
    await page.locator(".gov-login-card button[type=submit]").click();
    await expect(page.locator("#login-totp")).toHaveCount(0);
    expect(loginBodies).toHaveLength(1);
    expect(loginBodies[0]).toMatchObject({ username: "admin", totp: "123456" });
  });
});
