// FR-015 WP-4 domain-app sign-in (SCR-016) — TC-UI-001, 002, 003, 004, 008 (domain part), 009 (redirect/SsoGate)
// and AT-FR015-E01 / E02. Runs per domain UI (project metadata.slug) at 360x640 and 1280x800.
// All API responses are synthetic and served in the browser; tokens are random strings, not real JWS.
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

const PLATFORM = "http://platform.test/";

const EN = {
  platformTitle: "Sign in through the AP Police platform",
  platformContinue: "Continue to platform sign-in",
  offline: "Sign-in needs a connection. Reconnect and try again.",
  devMode: "Development mode: direct sign-in is enabled. It is off in all other environments.",
  returnToPlatform: "Return to the platform",
  replayed: "This launch link was already used. Launch the app again from the platform.",
  invalid: "The launch link is invalid or has expired.",
  continueLocal: "Continue to sign in",
};
const TE = {
  returnToPlatform: "ప్లాట్‌ఫామ్‌కు తిరిగి వెళ్లండి",
  replayed: "ఈ లాంచ్ లింక్ ఇప్పటికే ఉపయోగించబడింది. ప్లాట్‌ఫామ్ నుండి యాప్‌ను మళ్లీ లాంచ్ చేయండి.",
  invalid: "లాంచ్ లింక్ చెల్లదు లేదా గడువు ముగిసింది.",
  failedTitle: "సైన్-ఇన్ పూర్తి కాలేదు",
};

function slugOf(): string {
  return String(test.info().project.metadata.slug);
}

interface MockOptions {
  directLogin?: boolean;
  configStatus?: number;
  ssoError?: string;
  holdSso?: Promise<void>;
}

/** Mocks this UI's own API (same origin by build) and the platform launch target. */
async function mockApis(page: Page, opts: MockOptions = {}) {
  const calls = { config: 0, sso: [] as Array<{ body: unknown; referer: string | undefined }>, platform: [] as string[] };
  await page.route("**/api/v1/**", async (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/api/v1/auth/config") {
      calls.config += 1;
      if (opts.configStatus && opts.configStatus >= 400) {
        return route.fulfill({ status: opts.configStatus, json: { error: "INTERNAL_ERROR", message: "x", statusCode: opts.configStatus } });
      }
      return route.fulfill({ json: { directLogin: opts.directLogin === true, platformLoginUrl: PLATFORM } });
    }
    if (path === "/api/v1/auth/platform-sso") {
      calls.sso.push({ body: route.request().postDataJSON(), referer: route.request().headers()["referer"] });
      if (opts.holdSso) await opts.holdSso;
      const code = opts.ssoError ?? "PLATFORM_SSO_TOKEN_INVALID";
      return route.fulfill({ status: code === "PLATFORM_SSO_NO_LOCAL_USER" ? 403 : 401, json: { error: code, message: code, statusCode: 401 } });
    }
    if (path === "/api/v1/auth/me") return route.fulfill({ status: 401, json: { error: "AUTHENTICATION_REQUIRED", message: "x", statusCode: 401 } });
    return route.fulfill({ status: 404, json: { error: "NOT_FOUND", message: "x", statusCode: 404 } });
  });
  // The platform answers the launch navigation with 204 No Content, so the browser records the navigation
  // request (location.assign target) but stays on the card — the card can then be inspected and scanned.
  await page.route(`${PLATFORM}**`, async (route) => {
    calls.platform.push(route.request().url());
    return route.fulfill({ status: 204, body: "" });
  });
  return { calls };
}

/** Records whether a password input is ever attached, across the whole page lifetime. */
async function watchPasswordInputs(page: Page): Promise<{ seen: () => boolean }> {
  let seen = false;
  await page.exposeBinding("__pwSeen", () => {
    seen = true;
  });
  await page.addInitScript(() => {
    const check = () => {
      if (document.querySelector('input[type="password"]')) (window as unknown as { __pwSeen: () => void }).__pwSeen();
    };
    new MutationObserver(check).observe(document, { childList: true, subtree: true, attributes: true });
  });
  return { seen: () => seen };
}

async function blockingViolations(page: Page) {
  const scan = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  return scan.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id} (${v.impact}) on ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

test.describe("SCR-016 platform redirect (direct login off)", () => {
  test("TC-UI-001 / AT-FR015-E01: redirect card, then navigation to <platform>/domains/<slug>; never a password field", async ({ page }) => {
    const pw = await watchPasswordInputs(page);
    const { calls } = await mockApis(page);
    await page.goto("/");
    await expect(page.getByRole("heading", { name: EN.platformTitle })).toBeVisible();
    const button = page.getByRole("button", { name: EN.platformContinue });
    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();
    // Primary action: >= 3rem (48 px) on mobile, full width of the card below 48rem.
    const box = await button.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(page.viewportSize()!.width < 768 ? 47.5 : 43.5);
    if (page.viewportSize()!.width < 768) {
      const card = await page.locator(".platform-redirect__body").boundingBox();
      expect(Math.abs(box!.width - card!.width)).toBeLessThanOrEqual(1);
    }
    await expect.poll(() => calls.platform.length).toBeGreaterThan(0);
    expect(calls.platform[0]).toBe(`${PLATFORM}domains/${slugOf()}`);
    // Exactly one automatic navigation; the button repeats it.
    expect(calls.platform).toHaveLength(1);
    await button.click();
    await expect.poll(() => calls.platform.length).toBe(2);
    expect(calls.platform[1]).toBe(`${PLATFORM}domains/${slugOf()}`);
    // TC-UI-009: axe on the redirect card.
    expect(await blockingViolations(page)).toEqual([]);
    expect(pw.seen()).toBe(false);
  });

  test("config request fails: card without auto-redirect, button disabled, never the form", async ({ page }) => {
    const pw = await watchPasswordInputs(page);
    const { calls } = await mockApis(page, { configStatus: 503 });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: EN.platformTitle })).toBeVisible();
    await expect(page.getByRole("button", { name: EN.platformContinue })).toBeDisabled();
    await page.waitForTimeout(300);
    expect(calls.platform).toEqual([]);
    expect(pw.seen()).toBe(false);
  });

  test("TC-UI-002: offline shows login.offline + Retry and does not navigate; Retry re-checks", async ({ page }) => {
    // navigator.onLine is emulated (context.setOffline would also stop the page itself from loading).
    await page.addInitScript(() => {
      (window as unknown as { __offline: boolean }).__offline = true;
      Object.defineProperty(Navigator.prototype, "onLine", {
        configurable: true,
        get: () => !(window as unknown as { __offline: boolean }).__offline,
      });
    });
    const { calls } = await mockApis(page);
    await page.goto("/");
    await expect(page.getByText(EN.offline)).toBeVisible();
    const retry = page.locator(".platform-redirect__continue");
    await expect(retry).toBeVisible();
    await page.waitForTimeout(300);
    expect(calls.platform).toEqual([]);
    expect(calls.config).toBe(0);
    await page.evaluate(() => {
      (window as unknown as { __offline: boolean }).__offline = false;
    });
    await retry.click();
    await expect.poll(() => calls.platform.length).toBeGreaterThan(0);
  });
});

test.describe("SsoGate (AT-FR015-E02)", () => {
  for (const [code, message] of [
    ["PLATFORM_SSO_TOKEN_REPLAYED", EN.replayed],
    ["PLATFORM_SSO_TOKEN_INVALID", EN.invalid],
  ] as const) {
    test(`TC-UI-003: ${code} shows its message and only "Return to the platform"`, async ({ page }) => {
      const pw = await watchPasswordInputs(page);
      const { calls } = await mockApis(page, { ssoError: code });
      await page.goto("/#sso=launch-token-abcdefghijklmnop");
      await expect(page.getByText(message)).toBeVisible();
      const buttons = page.locator(".sso-gate__card button");
      await expect(buttons).toHaveCount(1);
      await expect(buttons.first()).toHaveText(EN.returnToPlatform);
      await expect(page.getByText(EN.continueLocal)).toHaveCount(0);
      expect(await blockingViolations(page)).toEqual([]);
      await buttons.first().click();
      await expect.poll(() => calls.platform.length).toBeGreaterThan(0);
      expect(calls.platform[0]).toBe(`${PLATFORM}domains/${slugOf()}`);
      expect(pw.seen()).toBe(false);
    });
  }

  test.describe("in Telugu", () => {
    test.use({ locale: "te-IN" });
    for (const [code, message] of [
      ["PLATFORM_SSO_TOKEN_REPLAYED", TE.replayed],
      ["PLATFORM_SSO_TOKEN_INVALID", TE.invalid],
    ] as const) {
      test(`TC-UI-003 (te): ${code} is shown in Telugu with no English literals`, async ({ page }) => {
        await mockApis(page, { ssoError: code });
        await page.goto("/#sso=launch-token-abcdefghijklmnop");
        await expect(page.getByText(message)).toBeVisible();
        await expect(page.getByRole("heading", { name: TE.failedTitle })).toBeVisible();
        await expect(page.locator(".sso-gate__card button")).toHaveText([TE.returnToPlatform]);
        const text = await page.locator(".sso-gate__card").innerText();
        expect(text).not.toMatch(/[A-Za-z]/);
        expect(await blockingViolations(page)).toEqual([]);
      });
    }
  });

  test("TC-UI-008: #sso and #dlg are scrubbed before the exchange request; ?sso= is ignored", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __hashAtExchange?: string; __urlAtExchange?: string };
      const original = window.fetch.bind(window);
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input instanceof Request ? input.url : input).includes("/api/v1/auth/platform-sso")) {
          w.__hashAtExchange = window.location.hash;
          w.__urlAtExchange = window.location.href;
        }
        return original(input, init);
      };
    });
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => (release = resolve));
    const { calls } = await mockApis(page, { ssoError: "PLATFORM_SSO_TOKEN_REPLAYED", holdSso: hold });
    const token = "launch-token-abcdefghijklmnop";
    await page.goto(`/#sso=${token}&dlg=delegation-token-xyz&keep=1`);
    // Exchanging state is announced politely (TC-UI-009 on the exchanging card).
    await expect(page.locator(".sso-gate__card[role=status][aria-live=polite]")).toBeVisible();
    await expect.poll(() => calls.sso.length).toBe(1);
    expect(await blockingViolations(page)).toEqual([]);
    const at = await page.evaluate(() => {
      const w = window as unknown as { __hashAtExchange?: string; __urlAtExchange?: string };
      return { hash: w.__hashAtExchange, url: w.__urlAtExchange, now: window.location.href };
    });
    expect(at.hash).toBe("#keep=1");
    expect(at.url).not.toContain(token);
    expect(at.url).not.toContain("dlg=");
    expect(at.now).not.toContain(token);
    expect(calls.sso[0].body).toEqual({ token });
    expect(calls.sso[0].referer ?? "").not.toContain(token);
    release();
    await expect(page.getByText(EN.replayed)).toBeVisible();
    // A query-string token is never read (D-5): no exchange, the redirect card instead.
    const second = await mockApis(page);
    await page.goto("about:blank");
    await page.goto(`/?sso=${token}`);
    await expect(page.getByRole("heading", { name: EN.platformTitle })).toBeVisible();
    expect(calls.sso.length + second.calls.sso.length).toBe(1);
  });
});

test.describe("dev mode (AUTH_DIRECT_LOGIN=true)", () => {
  test("TC-UI-004: existing form plus the login.dev_mode banner; SsoGate offers local sign-in too", async ({ page }) => {
    const { calls } = await mockApis(page, { directLogin: true, ssoError: "PLATFORM_SSO_TOKEN_INVALID" });
    await page.goto("/");
    await expect(page.getByText(EN.devMode)).toBeVisible();
    await expect(page.locator('input[type="password"]')).toHaveCount(1);
    expect(calls.platform).toEqual([]);

    await page.goto("about:blank");
    await page.goto("/#sso=launch-token-abcdefghijklmnop");
    await expect(page.getByText(EN.invalid)).toBeVisible();
    await expect(page.getByRole("button", { name: EN.continueLocal })).toBeVisible();
  });
});

test.describe("fragment hygiene before the bundle (FR-015 §2.5, security review L-8)", () => {
  test("TC-UI-008: #sso/#dlg are gone from the URL before any bundle script has loaded", async ({ page }) => {
    await mockApis(page, { ssoError: "PLATFORM_SSO_TOKEN_REPLAYED" });
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let bundleRequested = false;
    await page.route(/\/assets\/.*\.js(\?.*)?$/, async (route) => {
      bundleRequested = true;
      await hold;
      await route.continue();
    });
    const token = "launch-token-before-bundle-0123456789";
    await page.goto(`/#sso=${token}&dlg=delegation-token-xyz&keep=1`, { waitUntil: "commit" });
    await expect.poll(() => bundleRequested).toBe(true);
    // The bundle is still held: only the inline script in index.html can have run.
    const state = await page.evaluate(() => ({
      href: window.location.href,
      captured: (window as unknown as { __platformSso?: { sso: string | null; dlg: string | null } }).__platformSso ?? null,
    }));
    expect(state.href).not.toContain(token);
    expect(state.href).not.toContain("dlg=");
    expect(state.href).toContain("#keep=1");
    expect(state.captured).toEqual({ sso: token, dlg: "delegation-token-xyz" });
    release();
    await expect(page.getByText(EN.replayed)).toBeVisible();
    // The bundle consumed the captured value.
    expect(await page.evaluate(() => "__platformSso" in window)).toBe(false);
  });
});
