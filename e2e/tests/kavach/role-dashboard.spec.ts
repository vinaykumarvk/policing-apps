// TS-FR011-E2E-01 (SCR-008 Role dashboard) on mobile-en / mobile-te / desktop-en; kavach-api mocked in the browser with
// contract-shaped Dashboard / TrendResponse bodies (tile values per LLD FR-011 §6.3). Cases: lld/FR-011-tests.md
// TC-UI-011..014, TC-UI-016; acceptance AT-FR011-E08, E09, E10, E11, AT-FR011-10 (KPI order), AT-FR011-19.
import { expect, test, type Page, type Route } from "@playwright/test";
import { CIR1, FR011_PERSONAS, GNT, GNT1, KPI_SETS, LOCALES, PS1, dashboardFor, openScreen, overflowX, projectLang, smallTargets, type Persona } from "./kavach-fixtures";

test.use({ timezoneId: "Asia/Kolkata" });

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const LEVELS: Array<{ level: string; persona: Persona; node: string }> = [
  { level: "STATE", persona: FR011_PERSONAS.dgp, node: "ap" },
  { level: "RANGE", persona: FR011_PERSONAS.igR1, node: "ap.rng_guntur" },
  { level: "DISTRICT", persona: FR011_PERSONAS.spGnt, node: GNT },
  { level: "SUB_DIVISION", persona: FR011_PERSONAS.sdpoGnt1, node: GNT1 },
  { level: "CIRCLE", persona: FR011_PERSONAS.ciGnt1a, node: CIR1 },
  { level: "POLICE_STATION", persona: FR011_PERSONAS.shoPs1, node: PS1 },
];

async function dashRoutes(page: Page, over: Record<string, unknown> = {}): Promise<string[]> {
  const urls: string[] = [];
  await page.route("**/kavach/api/v1/dashboards/**", (route) => {
    const u = new URL(route.request().url());
    urls.push(u.pathname + u.search);
    return json(route, dashboardFor(u.pathname.split("/").pop() as string, u.searchParams.get("nodePath") as string, over));
  });
  return urls;
}

test.describe("SCR-008 role dashboard", () => {
  for (const { level, persona, node } of LEVELS) {
    test(`TC-UI-011 / AT-FR011-E08, AT-FR011-10: ${level} — tiles in the CAV-002 order, synthetic label on each, own node requested`, async ({ page }, info) => {
      const lang = projectLang(info.project.name);
      const L = LOCALES[lang];
      let urls: string[] = [];
      await openScreen(page, persona, "dashboard", lang, async () => (urls = await dashRoutes(page)));
      await expect(page.locator("#kv-main h1")).toHaveText(L["nav.dashboard"]);
      const tiles = page.locator(".kpi-grid [data-kpi]");
      await expect(tiles.first()).toBeVisible();
      const order = await page.locator("[data-kpi]").evaluateAll((els) => els.map((e) => e.getAttribute("data-kpi")));
      expect(order).toEqual(KPI_SETS[level]);
      for (const tile of await tiles.all()) await expect(tile.locator(".kpi-tile__synthetic")).toHaveText(L["common.synthetic"]);
      expect(urls[0]).toContain(`/kavach/api/v1/dashboards/${level}?nodePath=${encodeURIComponent(node).replace(/%2E/g, ".")}`);
      await expect(page.locator(".dash-header .fr-synthetic")).toBeVisible();
      await expect(page.getByText(L[`dashboard.level.${level}`])).toBeVisible();
      expect(await overflowX(page)).toBeLessThanOrEqual(0);
      expect(await smallTargets(page, ".role-dashboard")).toEqual([]);
    });
  }

  test("AT-FR011-E08 drill-downs, delta sentences and 'Not available' tiles (never 0)", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await openScreen(page, FR011_PERSONAS.spGnt, "dashboard", lang, () => dashRoutes(page));
    const fir = page.locator('[data-kpi="FIR_COUNT"]');
    await expect(fir).toContainText(L["dashboard.delta_up"].replace("{{percent}}", "20").replace("{{days}}", "30"));
    await expect(page.locator('[data-kpi="ANOMALIES"]')).toContainText(L["dashboard.not_available"]);
    await expect(page.locator('[data-kpi="ANOMALIES"] .kpi-tile__value')).not.toHaveText("0");
    await expect(page.locator('[data-kpi="OPEN_ALERTS"]')).toHaveClass(/kpi-tile--critical/);
    await page.locator('[data-kpi="OPEN_ALERTS"]').click();
    await expect(page).toHaveURL(new RegExp(`#/alerts\\?status=OPEN&area=${GNT.replace(/\./g, "\\.")}$`));
    await expect(page.locator("#kv-main h1")).toHaveText(L["nav.alerts"]);
    await page.goBack();
    await expect(page.locator("#kv-main h1")).toHaveText(L["nav.dashboard"]);
    await page.locator('[data-kpi="FIR_COUNT"]').click();
    await expect(page).toHaveURL(/#\/map\?area=ap\.rng_guntur\.dst_2814/);
    await expect(page.locator("#kv-main h1")).toHaveText(L["nav.map"]);
  });

  test("TC-UI-012 / AT-FR011-E09: the station dashboard leads with today's patrol plan; none issued → dashboard.no_plan", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await openScreen(page, FR011_PERSONAS.shoPs1, "dashboard", lang, () => dashRoutes(page));
    const plan = page.locator(".dash-card--plan");
    await expect(plan).toBeVisible();
    await expect(plan).toContainText(L["dashboard.no_plan"]);
    const first = await page.locator("[data-kpi]").first().getAttribute("data-kpi");
    expect(first).toBe("ISSUED_PLAN");
  });

  test("TC-UI-012 (issued): plan areas with officers and vehicles, issued by and validity", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    const plans = [{ recommendationId: "11111111-1111-4111-8111-111111111111", expiresAt: "2026-12-03T16:30:00Z", issuedBy: "sp_gnt", issuedAt: "2026-12-03T08:40:00Z", areas: [{ rankNo: 1, psCd: "28140001", beatOfficers: 4, vehicles: 1, cellGeom: null }] }];
    await openScreen(page, FR011_PERSONAS.shoPs1, "dashboard", lang, () => dashRoutes(page, { ISSUED_PLAN: { shiftDate: "2026-12-03", shift: "EVENING", plans } }));
    const plan = page.locator(".dash-card--plan");
    await expect(plan.getByRole("heading", { level: 2 })).toHaveText(L["dashboard.plan_title"].replace("{{shift}}", L["dashboard.shift_evening"]));
    await expect(plan).toContainText(L["dashboard.plan_area"].replace("{{rank}}", "1").replace("{{officers}}", "4").replace("{{vehicles}}", "1"));
  });

  test("AT-FR011-E09: PS1's dashboard leads with the issued plan (areas, officers, vehicles, issuer, expiry); PS9 → 'no plan issued'", async ({ page, context }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    // the server answers ISSUED_PLAN with only the plans that have an area at the asked station (SR-RECO-SHO)
    const issued = {
      shiftDate: "2026-12-03",
      shift: "EVENING",
      plans: [
        {
          recommendationId: "11111111-1111-4111-8111-111111111111",
          expiresAt: "2026-12-03T16:30:00Z",
          issuedBy: "sp_gnt",
          issuedAt: "2026-12-03T08:40:00Z",
          areas: [
            { rankNo: 1, psCd: "28140001", beatOfficers: 4, vehicles: 1, cellGeom: null },
            { rankNo: 2, psCd: "28140001", beatOfficers: 2, vehicles: 1, cellGeom: null },
          ],
        },
      ],
    };
    const routeFor = (p: Page) =>
      p.route("**/kavach/api/v1/dashboards/**", (route) => {
        const u = new URL(route.request().url());
        const node = u.searchParams.get("nodePath") as string;
        const over = node === PS1 ? { ISSUED_PLAN: issued } : { ISSUED_PLAN: { shiftDate: "2026-12-03", shift: "EVENING", plans: [] } };
        return json(route, dashboardFor(u.pathname.split("/").pop() as string, node, over));
      });
    await openScreen(page, FR011_PERSONAS.shoPs1, "dashboard", lang, () => routeFor(page));
    expect(await page.locator("[data-kpi]").first().getAttribute("data-kpi")).toBe("ISSUED_PLAN");
    const plan = page.locator(".dash-card--plan");
    for (const a of issued.plans[0].areas) {
      await expect(plan).toContainText(L["dashboard.plan_area"].replace("{{rank}}", String(a.rankNo)).replace("{{officers}}", String(a.beatOfficers)).replace("{{vehicles}}", String(a.vehicles)));
    }
    // issuer and expiry: the template's fixed words plus the issuer's name (times are formatted in IST by the app)
    const issuedLine = plan.locator("p", { hasText: "sp_gnt" });
    await expect(issuedLine).toHaveCount(1);
    for (const part of L["dashboard.plan_issued_by"].split(/\{\{\w+\}\}/).map((s) => s.trim()).filter(Boolean)) await expect(issuedLine).toContainText(part);
    await expect(issuedLine).toContainText(/16:30|4:30|22:00|10:00/);

    const PS9 = `${GNT}.sdv_281402.cir_28140201.ps_28140002`;
    const sho9: Persona = { username: "sho_ps9", displayName: "sho_ps9", roles: ["ap_officer", "sho"], scopePaths: [PS9], postings: [{ path: PS9, rank: "SHO", rank_level: 1, designation: `SHO ${PS9}` }] };
    const page9 = await context.newPage();
    await openScreen(page9, sho9, "dashboard", lang, () => routeFor(page9));
    expect(await page9.locator("[data-kpi]").first().getAttribute("data-kpi")).toBe("ISSUED_PLAN");
    await expect(page9.locator(".dash-card--plan")).toContainText(L["dashboard.no_plan"]);
    await expect(page9.locator(".dash-card--plan")).not.toContainText("sp_gnt");
    await page9.close();
  });

  test("TC-UI-013 / AT-FR011-E10: trend summary text, 'Show as table' with data-label cells; below district the district-only forecast note", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await openScreen(page, FR011_PERSONAS.sdpoGnt1, "dashboard", lang, async () => {
      await dashRoutes(page);
      await page.route("**/kavach/api/v1/analytics/trends*", (route) =>
        json(route, {
          nodePath: GNT1,
          crimeHead: "PRP",
          weeks: [
            { weekStart: "2026-11-16", count: 12, trend: null, seasonal: null, resid: null },
            { weekStart: "2026-11-23", count: 17, trend: null, seasonal: null, resid: null },
          ],
          forecast: [{ weekStart: "2026-12-07", predicted: 30, lower80: 24, upper80: 36 }],
          forecastScope: { level: "CONTAINING_DISTRICT", districtPath: GNT, districtNameEn: "Guntur", districtNameTe: "గుంటూరు", labelKey: "dashboard.forecast_district_only" },
          provenance: { datasetProvenance: "synthetic", modelVersionId: null, computedAt: "2026-12-03T00:00:00Z", stale: false },
        }),
      );
    });
    const card = page.locator(".dash-card--trend");
    await expect(card.locator(".dash-card__summary")).toContainText("17");
    await expect(card.locator(".dash-card__summary")).toContainText("30");
    await expect(card.locator(".dash-card__note")).toHaveText(L["dashboard.forecast_district_only"].replace("{{district}}", lang === "te" ? "గుంటూరు" : "Guntur"));
    await expect(card.locator(".trend-chart")).toBeVisible();
    // the forecast line is dashed (recharts path with stroke-dasharray)
    await expect(card.locator('.trend-chart path[stroke-dasharray="6 4"]').first()).toBeAttached();
    await card.getByRole("button", { name: L["common.show_table"] }).click();
    const rows = card.locator("table tbody tr");
    await expect(rows).toHaveCount(3);
    for (const cell of await card.locator("td").all()) expect(await cell.getAttribute("data-label")).toBeTruthy();
    await expect(rows.nth(2)).toContainText("24–36");
  });

  test("TC-UI-014 / AT-FR011-E11 (dashboard): offline → the cached dashboard with its time", async ({ page, context }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await openScreen(page, FR011_PERSONAS.spGnt, "dashboard", lang, () => dashRoutes(page));
    await expect(page.locator(".kpi-grid [data-kpi]").first()).toBeVisible();
    await page.waitForTimeout(1600); // the lazily loaded screens are prefetched while online
    await page.route("**/kavach/api/v1/**", (route) => route.abort("internetdisconnected"));
    await context.setOffline(true);
    await page.evaluate(() => (window.location.hash = "#/alerts"));
    await expect(page.locator("#kv-main h1")).toHaveText(L["nav.alerts"]);
    await page.evaluate(() => (window.location.hash = "#/dashboard"));
    await expect(page.locator(".fr-stale")).toContainText(L["common.cached_at"].split("{{time}}")[0].trim());
    await expect(page.locator(".kpi-grid [data-kpi]").first()).toBeVisible();
    await context.setOffline(false);
  });

  test("TC-UI-016 / AT-FR011-19: every FR-011 screen key exists in Telugu with a non-empty value", async () => {
    const prefixes = ["map.", "rules.", "alerts.", "dashboard.", "picker.", "level."];
    const keys = Object.keys(LOCALES.en).filter((k) => prefixes.some((p) => k.startsWith(p)));
    expect(keys.length).toBeGreaterThan(150);
    for (const k of keys) expect(LOCALES.te[k], k).toBeTruthy();
  });
});
