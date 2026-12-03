// TS-FR011-E2E-01 (SCR-006 Alert rules) on mobile-en / mobile-te / desktop-en; kavach-api mocked in the browser with
// contract-shaped AlertRule / CrimeHead bodies and ENV-API-CORE errors. Cases: lld/FR-011-tests.md TC-UI-007, TC-UI-008
// (+ read-only rules, switch, TC-UI-014/015 parts); acceptance AT-FR011-E05, AT-FR011-E06.
import { expect, test, type Page, type Route } from "@playwright/test";
import { FR011_PERSONAS, GNT, GNT1, LOCALES, openScreen, overflowX, projectLang, smallTargets, type Persona } from "./kavach-fixtures";

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const rule = (id: string, over: Record<string, unknown> = {}) => ({
  ruleId: `00000000-0000-4000-8000-00000000000${id}`,
  name: `Theft spike ${id}`,
  ownerUserId: "sp_gnt",
  nodePath: GNT1,
  areaPath: null,
  crimeHeads: ["PRP_THF", "PRP_BUR", "BOD", "PRP"],
  windowMinutes: 1440,
  threshold: 5,
  enabled: true,
  editable: true,
  createdAt: "2026-12-01T05:00:00Z",
  updatedAt: "2026-12-01T05:00:00Z",
  ...over,
});

interface RuleState {
  posts: Array<Record<string, unknown>>;
  patches: Array<Record<string, unknown>>;
}

async function ruleRoutes(page: Page, items: unknown[], o: { createError?: { status: number; code: string } } = {}): Promise<RuleState> {
  const st: RuleState = { posts: [], patches: [] };
  await page.route("**/kavach/api/v1/alert-rules**", async (route) => {
    const req = route.request();
    if (req.method() === "GET") return json(route, { items, nextCursor: null });
    if (req.method() === "POST") {
      const body = JSON.parse(req.postData() ?? "{}");
      st.posts.push(body);
      if (o.createError) return json(route, { error: o.createError.code, message: o.createError.code, statusCode: o.createError.status }, o.createError.status);
      return json(route, { ...rule("9"), ...body }, 201);
    }
    const body = JSON.parse(req.postData() ?? "{}");
    st.patches.push(body);
    const id = new URL(req.url()).pathname.split("/").pop();
    return json(route, { ...(items as Array<Record<string, unknown>>).find((r) => r.ruleId === id), ...body });
  });
  return st;
}

test.describe("SCR-006 alert rules", () => {
  test("TC-UI-007 / AT-FR011-E05: inline errors + summary; the server's area error lands on the Area field", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    let st: RuleState = { posts: [], patches: [] };
    await openScreen(page, FR011_PERSONAS.sdpoGnt1, "alert-rules", lang, async () => (st = await ruleRoutes(page, [], { createError: { status: 422, code: "ALERT_RULE_AREA_OUTSIDE_NODE" } })));
    await expect(page.getByRole("heading", { level: 2, name: L["rules.empty_title"] })).toBeVisible();
    await page.locator(".fr-toolbar").getByRole("button", { name: L["rules.new"] }).click();
    const dialog = page.getByRole("dialog", { name: L["rules.form_title_new"] });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel(L["rules.name"])).toBeFocused();
    await dialog.getByLabel(L["rules.window"]).fill("10");
    await dialog.getByLabel(L["rules.window_unit"]).selectOption("minutes");
    await dialog.getByLabel(L["rules.threshold"]).fill("0");
    await dialog.getByRole("button", { name: L["rules.save"] }).click();
    const summary = dialog.locator(".fr-error-summary");
    await expect(summary).toBeFocused();
    await expect(summary).toContainText(L["rules.error_summary"].replace("{{count}}", "4"));
    for (const k of ["rules.validation_name", "rules.validation_crime_heads", "rules.validation_window", "rules.validation_threshold"]) await expect(summary).toContainText(L[k]);
    expect(st.posts).toHaveLength(0);
    // fix every field; the server refuses the area (422) → shown on the Area field, the form is kept
    await dialog.getByLabel(L["rules.name"]).fill("Theft spike GNT1");
    await dialog.getByLabel(lang === "te" ? "దొంగతనం" : "Theft", { exact: true }).check();
    await dialog.getByLabel(L["rules.window"]).fill("24");
    await dialog.getByLabel(L["rules.window_unit"]).selectOption("hours");
    await dialog.getByLabel(L["rules.threshold"]).fill("5");
    await expect(dialog.locator(".rule-form__preview")).toContainText("5", { timeout: 3000 });
    await dialog.getByRole("button", { name: L["rules.save"] }).click();
    await expect(dialog.locator("#rule-area .fr-field__error")).toHaveText(L["errors.alert_rule_area_outside_node"]);
    await expect(dialog.getByLabel(L["rules.name"])).toHaveValue("Theft spike GNT1");
    expect(st.posts).toEqual([{ name: "Theft spike GNT1", nodePath: GNT1, crimeHeads: ["PRP_THF"], windowMinutes: 1440, threshold: 5, enabled: true }]);
    expect(await overflowX(page)).toBeLessThanOrEqual(0);
  });

  test("create succeeds: toast, list reloads; switch PATCHes {enabled}; read-only rules have no Edit and a disabled switch", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    let st: RuleState = { posts: [], patches: [] };
    const items = [rule("1"), rule("2", { name: "District rule", nodePath: GNT, editable: false, ownerUserId: "sp_gnt" })];
    await openScreen(page, FR011_PERSONAS.sdpoGnt1, "alert-rules", lang, async () => (st = await ruleRoutes(page, items)));
    const rows = page.locator(".rules-table tbody tr");
    await expect(rows).toHaveCount(2);
    for (const cell of await page.locator(".rules-table td").all()) expect(await cell.getAttribute("data-label")).toBeTruthy();
    await expect(rows.nth(0)).toContainText(L["rules.more_heads"].replace("{{count}}", "1"));
    await expect(rows.nth(0)).toContainText(L["rules.condition"].replace("{{threshold}}", "5").replace("{{window}}", L["rules.window_hours"].replace("{{count}}", "24")));
    await expect(rows.nth(1).getByRole("switch")).toBeDisabled();
    await expect(rows.nth(1)).toContainText(L["rules.read_only"]);
    await expect(rows.nth(1).getByRole("button", { name: new RegExp(L["rules.edit"]) })).toHaveCount(0);
    const sw = rows.nth(0).getByRole("switch");
    await expect(sw).toHaveAttribute("aria-checked", "true");
    await sw.click();
    await expect(sw).toHaveAttribute("aria-checked", "false");
    await expect(page.locator(".fr-toast")).toHaveText(L["rules.turned_off"]);
    expect(st.patches).toEqual([{ enabled: false }]);
    expect(await smallTargets(page)).toEqual([]);
  });

  for (const who of ["ciGnt1a", "shoPs1", "analyst"] as const) {
    test(`TC-UI-008 / AT-FR011-E06: ${who} has no Alert rules entry; the direct route shows rules.no_access`, async ({ page }, info) => {
      const lang = projectLang(info.project.name);
      const L = LOCALES[lang];
      const persona: Persona = FR011_PERSONAS[who];
      await openScreen(page, persona, "alert-rules", lang);
      await expect(page.getByRole("heading", { level: 1, name: L["common.no_access_title"] })).toBeVisible();
      await expect(page.getByText(L["rules.no_access"])).toBeVisible();
      await expect(page.locator(`.kv-nav__link[href="#/alert-rules"]`)).toHaveCount(0);
    });
  }
});
