// TS-FR011-E2E-01 (SCR-005 Crime map) on mobile-en / mobile-te / desktop-en. kavach-api mocked in the browser with
// contract-shaped MapLayer / DataQuality bodies; the same-origin tile paths answer 404 (no basemap file in the test
// build). Cases: lld/FR-011-tests.md TC-UI-001..006 (+ TC-UI-015 mobile checks); AT-FR011-12, -13, -14, E01..E04.
import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { FR011_PERSONAS, GNT, KRISHNA, LOCALES, openScreen, overflowX, projectLang, smallTargets } from "./kavach-fixtures";

test.use({ timezoneId: "Asia/Kolkata" });

const SYNTH = (over: Record<string, unknown> = {}) => ({ datasetProvenance: "synthetic", modelVersionId: null, computedAt: new Date().toISOString(), stale: false, ...over });
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const INCIDENTS = {
  type: "FeatureCollection",
  features: [
    { type: "Feature", geometry: { type: "Point", coordinates: [80.44, 16.3] }, properties: { fir_id: 101, crime_head_cd: "PRP_THF", ps_cd: "28140001", geo_precision: "OCCURRENCE", registered_at: new Date(Date.now() - 3600e3).toISOString() } },
    { type: "Feature", geometry: { type: "Point", coordinates: [80.45, 16.31] }, properties: { fir_id: 102, crime_head_cd: "BOD", ps_cd: "28140017", geo_precision: "STATION", registered_at: new Date(Date.now() - 7200e3).toISOString() } },
  ],
  provenance: SYNTH(),
  attribution: "© OpenStreetMap contributors (ODbL)",
};
const polygon = { type: "Polygon", coordinates: [[[80.40, 16.28], [80.46, 16.28], [80.46, 16.33], [80.40, 16.33], [80.40, 16.28]]] };
const HOTSPOTS = (stale = false, computedAt = new Date().toISOString()) => ({
  type: "FeatureCollection",
  features: [{ type: "Feature", geometry: polygon, properties: { cluster_no: 1, fir_count: 14, method: "DBSCAN", window_from: "2026-11-03T18:30:00Z", window_to: "2026-12-03T18:30:00Z", computed_at: computedAt, model_version_id: null } }],
  provenance: SYNTH({ stale, computedAt }),
});
const HEAT = { type: "FeatureCollection", features: [{ type: "Feature", geometry: polygon, properties: { density_rank: 1, fir_count: 9, heat_level: 5 } }], provenance: SYNTH() };

async function mapRoutes(page: Page, o: { staleHotspots?: boolean; heatDelayMs?: number } = {}): Promise<{ urls: string[] }> {
  const urls: string[] = [];
  await page.route("**/kavach/api/v1/map/**", async (route) => {
    const u = new URL(route.request().url());
    urls.push(u.pathname + u.search);
    if (u.pathname.endsWith("/incidents")) return json(route, INCIDENTS);
    if (u.pathname.endsWith("/hotspots")) return json(route, o.staleHotspots ? HOTSPOTS(true, "2026-12-01T05:30:00Z") : HOTSPOTS());
    if (u.pathname.endsWith("/heatmap")) {
      if (o.heatDelayMs) await new Promise((r) => setTimeout(r, o.heatDelayMs));
      return json(route, HEAT);
    }
    if (u.pathname.endsWith("/data-quality")) return json(route, { counts: { OCCURRENCE: 5, STATION: 3, NONE: 2 }, consumerLagSeconds: null, dlqSize: null, provenance: SYNTH() });
    return json(route, { type: "FeatureCollection", features: [], provenance: SYNTH() });
  });
  return { urls };
}

const isMobile = (page: Page) => (page.viewportSize()?.width ?? 1280) < 768;

/** The layer panel is a bottom sheet < 48rem (opened by 'Layers'), a side panel ≥ 48rem. */
async function openLayers(page: Page, L: Record<string, string>): Promise<void> {
  if (isMobile(page)) {
    const btn = page.getByRole("button", { name: L["map.layers"], exact: true });
    await expect(btn).toHaveAttribute("aria-expanded", "false");
    await btn.click();
    await expect(page.getByRole("dialog", { name: L["map.layers"] })).toBeVisible();
  }
}

test.describe("SCR-005 crime map", () => {
  test("TC-UI-001 / AT-FR011-12, -13, -14: basemap from /tiles/ap.pmtiles, boundaries from /tiles/martin/, no other host; attribution visible", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    const requests: Request[] = [];
    page.on("request", (r) => requests.push(r));
    await openScreen(page, FR011_PERSONAS.spGnt, "map", lang, () => mapRoutes(page));
    await expect(page.getByRole("region", { name: L["map.region_label"].replace("{{area}}", lang === "te" ? "గుంటూరు" : "Guntur") })).toBeVisible();
    await expect(page.getByText(L["map.attribution"])).toBeVisible();
    await expect.poll(() => requests.some((r) => new URL(r.url()).pathname === "/tiles/ap.pmtiles"), { timeout: 15000 }).toBe(true);
    await expect.poll(() => requests.some((r) => new URL(r.url()).pathname.startsWith("/tiles/martin/area_boundary/")), { timeout: 15000 }).toBe(true);
    const foreign = requests.map((r) => r.url()).filter((u) => /^https?:/.test(u) && new URL(u).hostname !== "127.0.0.1");
    expect(foreign).toEqual([]);
    expect(await overflowX(page)).toBeLessThanOrEqual(0);
    expect(await smallTargets(page)).toEqual([]);
  });

  test("TC-UI-002 / AT-FR011-E01: keyboard layer toggles with aria-pressed, per-layer Loading text, legend with computed time", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    let api: { urls: string[] } = { urls: [] };
    await openScreen(page, FR011_PERSONAS.spGnt, "map", lang, async () => (api = await mapRoutes(page, { heatDelayMs: 1500 })));
    await openLayers(page, L);
    const heat = page.getByRole("button", { name: L["map.layer_heatmap"] });
    await expect(heat).toHaveAttribute("aria-pressed", "false");
    await heat.focus();
    await page.keyboard.press("Enter");
    await expect(heat).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText(L["map.layer_loading"], { exact: true })).toBeVisible();
    await expect(page.getByText(L["map.layer_loading"], { exact: true })).toHaveCount(0, { timeout: 10000 });
    expect(api.urls.some((u) => u.startsWith("/kavach/api/v1/map/heatmap?areaPath=ap.rng_guntur.dst_2814&windowDays=30"))).toBe(true);
    await page.keyboard.press("Space");
    await expect(heat).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("Space");
    if (isMobile(page)) {
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: L["map.legend"] }).click();
    }
    const legend = page.locator(".map-legend:visible");
    await expect(legend).toContainText(L["map.legend_heat"]);
    await expect(legend).toContainText(L["map.legend_hotspot"]);
    await expect(legend.locator(".map-legend__at").first()).toBeVisible();
  });

  test("TC-UI-003 / VAL-005: a tampered area outside the jurisdiction resets to the officer's own node with a toast", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    let api: { urls: string[] } = { urls: [] };
    await openScreen(page, FR011_PERSONAS.spGnt, `map?area=${KRISHNA}&window=30`, lang, async () => (api = await mapRoutes(page)));
    await expect(page.locator(".fr-toast")).toHaveText(L["errors.out_of_scope"]);
    await expect.poll(() => api.urls.filter((u) => u.includes("/incidents")).length).toBeGreaterThan(0);
    expect(api.urls.every((u) => !u.includes(KRISHNA))).toBe(true);
    expect(api.urls.some((u) => u.includes(`areaPath=${GNT}`))).toBe(true);
  });

  test("TC-UI-004 / AT-FR011-E02: analytics down — last computed layer with its time; Recompute disabled with the reason", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await openScreen(page, FR011_PERSONAS.spGnt, "map", lang, () => mapRoutes(page, { staleHotspots: true }));
    const notice = page.locator(".fr-stale").first();
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(L["map.stale"].split("{{time}}")[0].trim());
    await expect(notice).toContainText(/2026|౨౦౨౬/);
    await openLayers(page, L);
    await expect(page.getByRole("button", { name: L["map.recompute"] })).toBeDisabled();
    await expect(page.getByText(L["map.recompute_unavailable"])).toBeVisible();
  });

  test("TC-UI-005 / AT-FR011-E03: offline — map region stays, cached layers with time, live updates paused, recompute disabled; data-quality NONE count", async ({ page, context }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await openScreen(page, FR011_PERSONAS.spGnt, "map", lang, () => mapRoutes(page));
    await openLayers(page, L);
    await page.getByRole("button", { name: L["map.data_quality"] }).click();
    await expect(page.locator(".data-quality__body")).toHaveText(L["map.data_quality_body"].replace("{{none}}", "2").replace("{{station}}", "3"));
    if (isMobile(page)) await page.keyboard.press("Escape");
    // the window change caches the 7-day layers, then the connection drops and the 30-day ones come from the cache
    await page.getByLabel(L["map.window"]).selectOption("7");
    await page.getByLabel(L["map.window"]).selectOption("30");
    await expect(page.locator(".fr-stale")).toHaveCount(0);
    await page.route("**/kavach/api/v1/**", (route) => route.abort("internetdisconnected"));
    await context.setOffline(true);
    await expect(page.getByText(L["map.live_paused"])).toBeVisible();
    await page.getByLabel(L["map.window"]).selectOption("7");
    await expect(page.locator(".fr-stale").filter({ hasText: L["common.cached_at"].split("{{time}}")[0].trim() })).toBeVisible();
    await expect(page.locator(".map-canvas")).toBeVisible();
    await expect(page.getByText(L["map.attribution"])).toBeVisible();
    await openLayers(page, L);
    await expect(page.getByRole("button", { name: L["map.recompute"] })).toBeDisabled();
    await context.setOffline(false);
  });

  test("TC-UI-006 / AT-FR011-E04: List view shows the same incidents and hotspots with data-label cells; station incidents use the hollow ring", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await openScreen(page, FR011_PERSONAS.spGnt, "map", lang, () => mapRoutes(page));
    await openLayers(page, L);
    await page.getByRole("button", { name: L["common.view_list"] }).click();
    if (isMobile(page)) await page.keyboard.press("Escape");
    const list = page.locator(".map-list");
    await expect(list.getByRole("heading", { level: 2 })).toBeVisible();
    const rows = list.locator("table").first().locator("tbody tr");
    await expect(rows).toHaveCount(2);
    for (const cell of await list.locator("td").all()) expect(await cell.getAttribute("data-label")).toBeTruthy();
    await expect(rows.nth(1).locator(".map-swatch--ring")).toHaveCount(1);
    await expect(rows.nth(0).locator(".map-swatch--dot")).toHaveCount(1);
    await expect(rows.nth(1)).toContainText(L["map.precision_station"]);
    const hotspotRows = list.locator("table").nth(1).locator("tbody tr");
    await expect(hotspotRows).toHaveCount(1);
    await expect(hotspotRows.first()).toContainText("14");
    // details open on activation (never hover only), rendered as text in a dialog with Close
    await rows.nth(0).getByRole("button", { name: L["map.open_details"] }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("28140001");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(await overflowX(page)).toBeLessThanOrEqual(0);
  });

  test("TC-UI-015 (map): no horizontal overflow at 320 px; attribution visible on the smallest phone", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await page.setViewportSize({ width: 320, height: 640 });
    await openScreen(page, FR011_PERSONAS.spGnt, "map", lang, () => mapRoutes(page));
    await expect(page.getByText(L["map.attribution"])).toBeVisible();
    expect(await overflowX(page)).toBeLessThanOrEqual(0);
  });
});
