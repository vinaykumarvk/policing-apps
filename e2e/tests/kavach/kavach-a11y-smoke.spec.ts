// TS-UI-A11Y-01 / FR-016 TC-UI-006 (kavach-ui shell part, NFR-6): axe WCAG 2 A/AA scan of the kavach-ui shell in
// English and Telugu — SsoGate (exchanging + failed), the signed-in shell (officer, analyst), the open language menu,
// the "More" drawer (< 48rem), the permission notice and the session-ended notice. 0 serious/critical violations.
// Runs in e2e/playwright.a11y.config.ts (projects kavach-a11y, kavach-a11y-mobile) and the kavach config.
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { DLG_TOKEN, FR011_PERSONAS, GNT1, LAUNCH_TOKEN, LOCALES, PERSONAS, animationsSettled, mockKavachApi, openScreen } from "./kavach-fixtures";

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

// FR-011 (P16) TC-UI-015 / AT-FR011-16: SCR-005 crime map (+ layer panel), SCR-006 alert rules (+ rule form), SCR-007 alerts
// (+ close confirmation), SCR-008 role dashboard — axe WCAG 2 A/AA in English and Telugu, 0 serious/critical.
const ALERT = {
  alertId: "00000000-0000-4000-8000-000000000077",
  source: "RULE",
  ruleId: "00000000-0000-4000-8000-000000000001",
  ruleName: "Theft spike GNT1",
  nodePath: GNT1,
  crimeHeadCd: "PRP_THF",
  observedCount: 7,
  windowFrom: null,
  windowTo: null,
  status: "OPEN",
  acknowledgedBy: null,
  acknowledgedAt: null,
  closedBy: null,
  closedAt: null,
  ruleThreshold: 5,
  ruleWindowMinutes: 1440,
  raisedAt: "2026-12-03T05:00:00Z",
};
const RULE = {
  ruleId: "00000000-0000-4000-8000-000000000001",
  name: "Theft spike GNT1",
  ownerUserId: "sdpo_gnt1",
  nodePath: GNT1,
  areaPath: null,
  crimeHeads: ["PRP_THF"],
  windowMinutes: 1440,
  threshold: 5,
  enabled: true,
  editable: true,
  createdAt: "2026-12-01T05:00:00Z",
  updatedAt: "2026-12-01T05:00:00Z",
};

for (const lang of ["en", "te"] as const) {
  const L = LOCALES[lang];
  test.describe(`kavach-ui FR-011 screens axe (${lang})`, () => {
    test(`crime map and its layer panel have no serious or critical violations (${lang})`, async ({ page }) => {
      await openScreen(page, FR011_PERSONAS.spGnt, "map", lang);
      await expect(page.getByText(L["map.attribution"])).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
      const layers = page.getByRole("button", { name: L["map.layers"], exact: true });
      if (await layers.isVisible()) {
        await layers.click();
        await expect(page.getByRole("dialog")).toBeVisible();
        expect(await blockingViolations(page)).toEqual([]);
      }
    });

    test(`alert rules list and rule form have no serious or critical violations (${lang})`, async ({ page }) => {
      await openScreen(page, FR011_PERSONAS.sdpoGnt1, "alert-rules", lang, () =>
        page.route("**/kavach/api/v1/alert-rules*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [RULE], nextCursor: null }) })),
      );
      await expect(page.locator(".rules-table tbody tr")).toHaveCount(1);
      expect(await blockingViolations(page)).toEqual([]);
      await page.locator(".fr-toolbar").getByRole("button", { name: L["rules.new"] }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
    });

    test(`alerts list and close confirmation have no serious or critical violations (${lang})`, async ({ page }) => {
      await openScreen(page, FR011_PERSONAS.sdpoGnt1, "alerts", lang, () =>
        page.route((url) => url.pathname === "/kavach/api/v1/alerts", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [ALERT], nextCursor: null }) })),
      );
      await expect(page.locator(".alert-card")).toHaveCount(1);
      expect(await blockingViolations(page)).toEqual([]);
      await page.getByRole("button", { name: L["alerts.close"] }).click();
      await expect(page.getByRole("alertdialog")).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
    });

    test(`role dashboards (district, station) have no serious or critical violations (${lang})`, async ({ page }) => {
      await openScreen(page, FR011_PERSONAS.spGnt, "dashboard", lang);
      await expect(page.locator(".kpi-grid [data-kpi]").first()).toBeVisible();
      await expect(page.locator(".dash-card__summary")).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
    });

    test(`station dashboard with the patrol-plan card has no serious or critical violations (${lang})`, async ({ page }) => {
      await openScreen(page, FR011_PERSONAS.shoPs1, "dashboard", lang);
      await expect(page.locator(".dash-card--plan")).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
    });
  });
}
