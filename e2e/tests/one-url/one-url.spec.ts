/**
 * ADR-006 Phase 2 exit criterion (P2-06), in a real browser against the running one-URL stack: an officer signs in once
 * at the edge, opens dopams, forensic, social-media and kavach from their tiles on the same host with each domain's own
 * API answering the platform access cookie, and logging out ends access on every mount.
 *
 *   EDGE_URL        https origin printed by deploy/docker-compose/one-url-up.sh (last stdout line EDGE_URL=...)
 *   ONE_URL_USER    platform user created by the up script (default oneurl.officer)
 *   ONE_URL_PASSWORD, ONE_URL_OTP   the values the up script was started with (env only, never committed)
 *
 * Config: e2e/playwright.one-url.config.ts. Nothing is mocked; no request is intercepted.
 */
import { expect, test, type Page, type Response } from "@playwright/test";

const EDGE_URL = (process.env.EDGE_URL ?? "").replace(/\/+$/, "");
const USER = process.env.ONE_URL_USER || "oneurl.officer";
const PASSWORD = process.env.ONE_URL_PASSWORD ?? "";
const OTP = process.env.ONE_URL_OTP ?? "";

/** D-P2-1 mount table: launch slug (tile /domains/<slug>), UI mount and API prefix /api/<audience>/. */
const DOMAINS = [
  { slug: "dopams", mount: "/dopams/", audience: "dopams" },
  { slug: "forensic", mount: "/forensic/", audience: "forensic" },
  { slug: "social-media", mount: "/social/", audience: "social-media" },
  { slug: "kavach", mount: "/kavach/", audience: "kavach" },
] as const;

const LOGIN_FORM = "#login-username";

/** A response from this audience's API through the edge (/api/<audience>/...). */
function isDomainApi(response: Response, audience: string): boolean {
  const url = new URL(response.url());
  return url.origin === new URL(EDGE_URL).origin && url.pathname.startsWith(`/api/${audience}/`);
}

/**
 * Counts how many documents rendered the platform login form: an init script (runs in every new document) watches the
 * DOM and reports the first appearance of the form once per document.
 */
async function countLoginScreens(page: Page): Promise<string[]> {
  const shown: string[] = [];
  await page.exposeBinding("__oneUrlLoginShown", (_source, href: string) => {
    shown.push(href);
  });
  await page.addInitScript((selector: string) => {
    let reported = false;
    const report = () => {
      if (reported || !document.querySelector(selector)) return;
      reported = true;
      (window as unknown as { __oneUrlLoginShown: (href: string) => void }).__oneUrlLoginShown(location.href);
    };
    new MutationObserver(report).observe(document, { childList: true, subtree: true });
    document.addEventListener("DOMContentLoaded", report);
  }, LOGIN_FORM);
  return shown;
}

test.describe("one URL: one sign-in, four domains on one host, logout everywhere", () => {
  test.skip(!EDGE_URL || !PASSWORD || !OTP, "needs EDGE_URL, ONE_URL_PASSWORD and ONE_URL_OTP from one-url-up.sh");

  test("officer journey across dopams, forensic, social-media and kavach", async ({ page }) => {
    const edgeOrigin = new URL(EDGE_URL).origin;
    expect(edgeOrigin.startsWith("https://")).toBe(true);

    // Every top-level navigation (incl. /domains/<slug> launches and login redirects) stays on the edge origin.
    const navigations: string[] = [];
    page.on("request", (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations.push(request.url());
    });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) navigations.push(frame.url());
    });
    const loginScreens = await countLoginScreens(page);
    const expectSameOrigin = () => {
      const foreign = navigations.filter((u) => !u.startsWith("about:") && new URL(u).origin !== edgeOrigin);
      expect(foreign, "every navigation stays on the edge origin").toEqual([]);
      expect(new URL(page.url()).origin).toBe(edgeOrigin);
    };

    // 1. One sign-in at the edge's login page.
    await page.goto("/login");
    await expect(page.locator(LOGIN_FORM)).toBeVisible();
    await page.locator(LOGIN_FORM).fill(USER);
    await page.locator("#login-password").fill(PASSWORD);
    await page.locator("#login-totp").fill(OTP);
    const login = page.waitForResponse(
      (r) => r.url() === `${EDGE_URL}/api/v1/platform/auth/login` && r.request().method() === "POST",
    );
    await page.locator("form.gov-login-card button[type=submit]").click();
    expect((await login).status()).toBe(200);
    await expect(page.locator("#apps")).toBeVisible();
    expectSameOrigin();

    // 2. Each domain from its tile: the mount loads on the same host and its own API answers with the access cookie.
    for (const domain of DOMAINS) {
      if (new URL(page.url()).pathname !== "/") await page.goto("/");
      const tile = page.locator(`#apps a.launch-link[href="/domains/${domain.slug}"]`);
      await expect(tile, `${domain.slug} tile on the shell`).toBeVisible();

      const authenticated = page.waitForResponse(
        (r) => isDomainApi(r, domain.audience) && r.status() === 200,
        { timeout: 90_000 },
      );
      await tile.click();
      await page.waitForURL((url) => url.origin === edgeOrigin && url.pathname.startsWith(domain.mount), {
        timeout: 60_000,
      });
      const answered = await authenticated;
      expect(new URL(answered.url()).pathname.startsWith(`/api/${domain.audience}/`)).toBe(true);
      // the edge's request id comes back on the domain API's response (D-P2-2/D-P2-7)
      expect(answered.headers()["x-request-id"] ?? "").toMatch(/^[0-9a-f]{32}$/);
      // the mount is a signed-in screen, not a sign-in redirect
      await expect(page.locator(LOGIN_FORM)).toHaveCount(0);
      expect(new URL(page.url()).pathname.startsWith(domain.mount)).toBe(true);
      expectSameOrigin();

      // back to the shell through the domain's own "All apps" link (D-P2-6) when the header shows it
      const allApps = page.locator("a.all-apps-link").first();
      if (await allApps.isVisible().catch(() => false)) {
        await allApps.click();
        await page.waitForURL((url) => url.origin === edgeOrigin && url.pathname === "/");
      } else {
        await page.goto("/");
      }
      await expect(page.locator("#apps")).toBeVisible();
      expectSameOrigin();
    }

    // The platform login page was shown exactly once for the whole four-domain journey.
    expect(loginScreens, "login screen documents before logout").toHaveLength(1);

    // 3. Logout ends access everywhere.
    const logout = page.waitForResponse(
      (r) => r.url() === `${EDGE_URL}/api/v1/platform/auth/logout` && r.request().method() === "POST",
    );
    await page.locator("button.sign-out").click();
    expect((await logout).status()).toBeLessThan(300);
    await expect(page.locator(LOGIN_FORM)).toBeVisible();

    for (const domain of DOMAINS) {
      const okAfterLogout: string[] = [];
      const watch = (r: Response) => {
        if (isDomainApi(r, domain.audience) && r.status() === 200) okAfterLogout.push(r.url());
      };
      page.on("response", watch);
      const before = navigations.length;
      await page.goto(domain.mount);
      // the mount's API refuses (no access cookie, platform session revoked) and the app sends the browser to sign-in
      await page.waitForURL((url) => url.origin === edgeOrigin && !url.pathname.startsWith(domain.mount), {
        timeout: 60_000,
      });
      await expect(page.locator(LOGIN_FORM), `${domain.mount} ends on the platform sign-in`).toBeVisible();
      const sentToLogin = navigations.slice(before).some((u) => new URL(u).pathname === "/login");
      expect(sentToLogin, `${domain.mount} redirected to /login`).toBe(true);
      page.off("response", watch);
      expect(okAfterLogout, `${domain.audience} API answered nothing after logout`).toEqual([]);
      expectSameOrigin();
    }
  });
});
