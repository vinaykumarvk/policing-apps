// kavach-ui shell (UX handoff SCR-001) on mobile-en / mobile-te / desktop-en (TE-PLAYWRIGHT-KAVACH):
//   FR-008-tests TC-UI-011 / AT-FR008-E03 (launch → SsoGate → role home, no login form), AT-FR008-E04 (navigation by
//   role + permission notice), FR-015-tests TC-UI-006 / AT-FR015-E04 (session end → return notice, no credential
//   input), TC-UI-008 (fragment hygiene before the bundle; token never in history, storage or Referer), FR-016-tests
//   TC-UI-003 / AT-FR016-02 (Telugu everywhere, no raw keys), TC-UI-004 (320 px, bottom-nav labels), plus the
//   CLAUDE.md mobile-first checks (touch targets, sidebar ≥ 48rem / bottom nav < 48rem, skip link).
import { expect, test, type Page } from "@playwright/test";
import { DLG_TOKEN, LAUNCH_TOKEN, LOCALES, PERSONAS, mockKavachApi, projectLang, type Lang } from "./kavach-fixtures";

const launchPath = (extra = "") => `/kavach/#sso=${encodeURIComponent(LAUNCH_TOKEN)}&dlg=${encodeURIComponent(DLG_TOKEN)}${extra}`;

async function useLanguage(page: Page, lang: Lang): Promise<void> {
  if (lang === "en") return;
  await page.addInitScript((value) => {
    try {
      window.localStorage.setItem("kavach_lang", value);
    } catch {
      /* storage unavailable */
    }
  }, lang);
}

const isMobile = (page: Page) => (page.viewportSize()?.width ?? 1280) < 768;

test.describe("SCR-001 launch and SSO entry", () => {
  test("TC-UI-011 / AT-FR008-E03: SP launch shows the signing-in status, then lands on the dashboard — no login form", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await useLanguage(page, lang);
    const api = await mockKavachApi(page, { persona: PERSONAS.spGuntur, ssoDelayMs: 600 });
    await page.goto(launchPath());
    const status = page.getByRole("status");
    await expect(status).toContainText(L["sso.exchanging_title"]);
    await expect(page.getByRole("heading", { level: 1, name: L["nav.dashboard"] })).toBeVisible();
    await expect(page).toHaveURL(/\/kavach\/#\/dashboard$/);
    await expect(page.locator("input, textarea, select")).toHaveCount(0);
    expect(api.calls.sso).toHaveLength(1);
    expect(api.calls.sso[0].body).toEqual({ token: LAUNCH_TOKEN, delegationToken: DLG_TOKEN });
    await expect(page).toHaveTitle(`${L["nav.dashboard"]} · ${lang === "te" ? L["app.brand"] : "AP KAVACH"}`);
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
  });

  test("TC-UI-008: sso/dlg leave the URL before any bundle script; never in history, storage, cookies or a Referer", async ({ page }) => {
    const api = await mockKavachApi(page, { persona: PERSONAS.spGuntur });
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let bundleRequested = false;
    await page.route(/\/kavach\/assets\/.*\.js(\?.*)?$/, async (route) => {
      bundleRequested = true;
      await hold;
      await route.continue();
    });
    await page.goto(launchPath("&keep=1"), { waitUntil: "commit" });
    await expect.poll(() => bundleRequested).toBe(true);
    const before = await page.evaluate(() => ({
      href: window.location.href,
      captured: (window as unknown as { __kavachSso?: unknown }).__kavachSso ?? null,
      historyLength: window.history.length,
    }));
    expect(before.href).not.toContain(LAUNCH_TOKEN);
    expect(before.href).not.toContain("dlg=");
    expect(before.href).toContain("#keep=1");
    expect(before.captured).toEqual({ sso: LAUNCH_TOKEN, dlg: DLG_TOKEN });
    release();
    await expect(page.locator("#kv-main h1")).toBeVisible();

    const after = await page.evaluate(() => ({
      global: "__kavachSso" in window,
      href: window.location.href,
      local: JSON.stringify({ ...window.localStorage }),
      session: JSON.stringify({ ...window.sessionStorage }),
      cookie: document.cookie,
      historyLength: window.history.length,
    }));
    expect(after.global).toBe(false);
    for (const value of [after.href, after.local, after.session, after.cookie]) {
      expect(value).not.toContain(LAUNCH_TOKEN);
      expect(value).not.toContain(DLG_TOKEN);
    }
    // replaceState only: the launch did not add a history entry (none ever held the fragment after the inline script)
    expect(after.historyLength).toBe(before.historyLength);
    for (const r of api.calls.all) {
      expect(r.url()).not.toContain(LAUNCH_TOKEN);
      expect(r.url()).not.toContain(DLG_TOKEN);
      expect((await r.headerValue("referer")) ?? "").not.toContain(LAUNCH_TOKEN);
    }
  });

  test("SsoGate failure: error-specific message and only 'Return to the platform' (replayed link)", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await useLanguage(page, lang);
    await mockKavachApi(page, { ssoError: { status: 401, code: "PLATFORM_SSO_TOKEN_REPLAYED" } });
    await page.goto(launchPath());
    await expect(page.getByRole("heading", { level: 1, name: L["sso.failed_title"] })).toBeVisible();
    await expect(page.getByText(L["errors.platform_sso_token_replayed"])).toBeVisible();
    const back = page.getByRole("link", { name: L["common.return_to_platform"] });
    await expect(back).toHaveAttribute("href", "/");
    await expect(page.locator("input, textarea, select, button")).toHaveCount(0);
  });

  test("no posting (SCOPE_NOT_RESOLVED at the exchange) → its own message, no form", async ({ page }) => {
    await mockKavachApi(page, { ssoError: { status: 403, code: "SCOPE_NOT_RESOLVED" } });
    await page.goto(launchPath());
    await expect(page.getByText(LOCALES.en["errors.scope_not_resolved"])).toBeVisible();
    await expect(page.locator("input")).toHaveCount(0);
  });
});

test.describe("AT-FR015-E04 / TC-UI-006 session end", () => {
  test("revoked server-side → navigating shows 'Your session has ended' with a Return link; no credential input", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await useLanguage(page, lang);
    const api = await mockKavachApi(page, { persona: PERSONAS.spGuntur });
    await page.goto(launchPath());
    await expect(page.getByRole("heading", { level: 1, name: L["nav.dashboard"] })).toBeVisible();
    api.revoke();
    await page.evaluate(() => {
      window.location.hash = "#/map";
    });
    await expect(page.getByRole("heading", { level: 1, name: L["common.session_expired_title"] })).toBeVisible();
    await expect(page.getByText(L["common.session_expired_body"])).toBeVisible();
    await expect(page.getByRole("link", { name: L["common.return_to_platform"] })).toHaveAttribute("href", "/");
    await expect(page.locator("input, textarea, select")).toHaveCount(0);
  });

  test("opening KAVACH without a session (bookmark) → the same notice, never a login form", async ({ page }) => {
    await mockKavachApi(page, { signedIn: false });
    await page.goto("/kavach/#/dashboard");
    await expect(page.getByRole("heading", { level: 1, name: LOCALES.en["common.session_expired_title"] })).toBeVisible();
    await expect(page.locator("input")).toHaveCount(0);
  });

  test("sign out: POST logout, then back to the platform", async ({ page }) => {
    const api = await mockKavachApi(page, { persona: PERSONAS.spGuntur });
    await page.route(/\/$/, (route) =>
      route.request().resourceType() === "document" && !route.request().url().includes("/kavach/")
        ? route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>platform</title><h1>platform</h1>" })
        : route.continue(),
    );
    await page.goto(launchPath());
    await expect(page.locator("#kv-main h1")).toBeVisible();
    await page.locator(".kv-avatar__button").click();
    await page.getByRole("button", { name: LOCALES.en["common.sign_out"] }).click();
    await expect(page).toHaveURL(/127\.0\.0\.1:\d+\/$/);
    expect(api.calls.logout).toBe(1);
  });
});

test.describe("AT-FR008-E04 navigation matches the role", () => {
  async function navLabels(page: Page, L: Record<string, string>): Promise<string[]> {
    if (!isMobile(page)) return page.locator(".kv-sidebar .kv-nav__link").allTextContents();
    const bottom = await page.locator(".kv-bottomnav .kv-nav__link").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? ""));
    const moreButton = page.locator(".kv-bottomnav button.kv-nav__link");
    if ((await moreButton.count()) === 0) return bottom;
    await moreButton.click();
    const drawer = await page.locator(".kv-drawer .kv-nav__link").allTextContents();
    await page.getByRole("button", { name: L["nav.menu_close"] }).click();
    return [...bottom.filter((l) => l !== L["nav.menu_open"]), ...drawer];
  }

  // requirements v1.9 R-05 / UX handoff Amendment R-05: the district crime analyst also gets Patrol plans (Generate plan)
  test("analyst: Ask CCTNS, Image analysis, Patrol plans, Model evaluation only; #/dashboard and #/signoff show the permission notice", async ({ page }, info) => {
    const L = LOCALES[projectLang(info.project.name)];
    await useLanguage(page, projectLang(info.project.name));
    await mockKavachApi(page, { persona: PERSONAS.analyst });
    await page.goto(launchPath());
    await expect(page.getByRole("heading", { level: 1, name: L["nav.query"] })).toBeVisible();
    const labels = (await navLabels(page, L)).map((s) => s.trim());
    expect(labels.sort()).toEqual([L["nav.evaluation"], L["nav.images"], L["nav.query"], L["nav.recommendations"]].sort());
    for (const route of ["#/dashboard", "#/signoff"]) {
      await page.evaluate((h) => {
        window.location.hash = h;
      }, route);
      await expect(page.getByRole("heading", { level: 1, name: L["common.no_access_title"] })).toBeVisible();
      await expect(page.getByRole("button", { name: L["common.go_home"] })).toBeVisible();
    }
    await page.getByRole("button", { name: L["common.go_home"] }).click();
    await expect(page.getByRole("heading", { level: 1, name: L["nav.query"] })).toBeVisible();
  });

  test("SHO: Ask CCTNS and Image analysis besides Dashboard, Map, Alerts", async ({ page }, info) => {
    const L = LOCALES[projectLang(info.project.name)];
    await useLanguage(page, projectLang(info.project.name));
    await mockKavachApi(page, { persona: PERSONAS.sho });
    await page.goto(launchPath());
    await expect(page.getByRole("heading", { level: 1, name: L["nav.dashboard"] })).toBeVisible();
    const labels = (await navLabels(page, L)).map((s) => s.trim());
    for (const key of ["nav.dashboard", "nav.map", "nav.alerts", "nav.query", "nav.images", "nav.signoff"]) expect(labels).toContain(L[key]);
    expect(labels).not.toContain(L["nav.alert_rules"]);
    expect(labels).not.toContain(L["nav.recommendations"]);
  });

  test("platform administrator: Model evaluation only (home); #/map and #/query show the permission notice", async ({ page }, info) => {
    const L = LOCALES[projectLang(info.project.name)];
    await useLanguage(page, projectLang(info.project.name));
    await mockKavachApi(page, { persona: PERSONAS.admin });
    await page.goto(launchPath());
    await expect(page.getByRole("heading", { level: 1, name: L["nav.evaluation"] })).toBeVisible();
    if (isMobile(page)) await expect(page.locator(".kv-bottomnav")).toHaveCount(0);
    else expect((await navLabels(page, L)).map((s) => s.trim())).toEqual([L["nav.evaluation"]]);
    for (const route of ["#/map", "#/query"]) {
      await page.evaluate((h) => {
        window.location.hash = h;
      }, route);
      await expect(page.getByRole("heading", { level: 1, name: L["common.no_access_title"] })).toBeVisible();
    }
  });
});

test.describe("AT-FR016-02 / TC-UI-003 Telugu everywhere", () => {
  test("switching to తెలుగు (or a te session): no visible string equals its English value, no raw keys", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    await mockKavachApi(page, { persona: PERSONAS.spGuntur, ...(lang === "te" ? { language: "te" as const } : {}) });
    await page.goto(launchPath());
    await expect(page.locator("#kv-main h1")).toBeVisible();
    if (lang === "en") {
      await page.locator(".lang-switcher__button").click();
      await page.getByRole("menuitemradio", { name: "తెలుగు" }).click();
    }
    await expect(page.locator("html")).toHaveAttribute("lang", "te");
    await expect(page.locator("#kv-main h1")).toHaveText(LOCALES.te["nav.dashboard"]);
    const text = await page.locator("body").innerText();
    expect(text).not.toMatch(/\b(app|nav|common|sso|shell|errors)\.[a-z_]+\b/);
    // allow-list: brand-free data values (the jurisdiction path), language names, numbers
    const allow = new Set(["English", "EN", "ap.rng_guntur.dst_2814"]);
    for (const [key, value] of Object.entries(LOCALES.en)) {
      if (allow.has(value) || LOCALES.te[key] === value || /\{\{/.test(value)) continue;
      expect(text, `English string of ${key} still visible`).not.toContain(value);
    }
  });
});

test.describe("mobile-first layout (CLAUDE.md; TC-UI-004)", () => {
  test("< 48rem: bottom nav + More drawer, no sidebar; ≥ 48rem: sidebar, no bottom nav; skip link first", async ({ page }) => {
    await mockKavachApi(page, { persona: PERSONAS.spGuntur });
    await page.goto(launchPath());
    await expect(page.locator("#kv-main h1")).toBeVisible();
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.className)).toContain("skip-link");
    if (isMobile(page)) {
      await expect(page.locator(".kv-bottomnav")).toBeVisible();
      await expect(page.locator(".kv-sidebar")).toBeHidden();
      const more = page.locator(".kv-bottomnav button.kv-nav__link");
      await expect(more).toHaveAttribute("aria-expanded", "false");
      await more.click();
      await expect(more).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
    } else {
      await expect(page.locator(".kv-sidebar")).toBeVisible();
      await expect(page.locator(".kv-bottomnav")).toBeHidden();
      const box = await page.locator(".kv-sidebar").boundingBox();
      expect(Math.round(box!.width)).toBe(256); // 16rem
    }
  });

  test("touch targets ≥ 2.75rem (44 px) with ≥ 0.5rem gaps between bottom-nav tabs", async ({ page }) => {
    await mockKavachApi(page, { persona: PERSONAS.spGuntur });
    await page.goto(launchPath());
    await expect(page.locator("#kv-main h1")).toBeVisible();
    const targets = page.locator(".kv-appbar a, .kv-appbar button, .kv-nav__link:visible");
    const n = await targets.count();
    expect(n).toBeGreaterThan(2);
    for (let i = 0; i < n; i++) {
      const box = await targets.nth(i).boundingBox();
      if (!box) continue;
      expect(box.height, await targets.nth(i).evaluate((e) => e.outerHTML.slice(0, 80))).toBeGreaterThanOrEqual(44);
    }
    if (isMobile(page)) {
      const boxes = await page.locator(".kv-bottomnav .kv-nav__link").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()));
      for (let i = 1; i < boxes.length; i++) expect(boxes[i].left - boxes[i - 1].right).toBeGreaterThanOrEqual(8);
    }
  });

  test("TC-UI-004: Telugu at 320×568 — no horizontal overflow; bottom-nav labels single-line with the full text in aria-label", async ({ page }, info) => {
    void info; // every project runs the small-phone case (320 px is below 48rem: bottom nav)
    await page.setViewportSize({ width: 320, height: 568 });
    await mockKavachApi(page, { persona: PERSONAS.spGuntur, language: "te" });
    await page.goto(launchPath());
    await expect(page.locator("#kv-main h1")).toHaveText(LOCALES.te["nav.dashboard"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    const labels = await page.locator(".kv-bottomnav .kv-nav__label--clamp").evaluateAll((els) =>
      els.map((e) => ({ ws: getComputedStyle(e).whiteSpace, overflow: getComputedStyle(e).textOverflow })),
    );
    expect(labels.length).toBeGreaterThan(0);
    for (const l of labels) expect(l).toEqual({ ws: "nowrap", overflow: "ellipsis" });
    const aria = await page.locator(".kv-bottomnav a.kv-nav__link").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
    expect(aria).toEqual([LOCALES.te["nav.dashboard"], LOCALES.te["nav.map"], LOCALES.te["nav.alerts"], LOCALES.te["nav.signoff"]]);
  });
});
