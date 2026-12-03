// TS-FR011-E2E-01 (SCR-007 Alerts) on mobile-en / mobile-te / desktop-en; kavach-api mocked in the browser with
// contract-shaped Alert bodies (API-KAV-ALERT-005..007, A-6 fields) and ENV-API-CORE errors. Cases: lld/FR-011-tests.md
// TC-UI-009, TC-UI-010, TC-UI-014 (alerts part), filter chips aria-pressed; acceptance AT-FR011-E07, AT-FR011-E11.
import { expect, test, type Page, type Route } from "@playwright/test";
import { FR011_PERSONAS, GNT1, LOCALES, openScreen, overflowX, projectLang, smallTargets } from "./kavach-fixtures";

test.use({ timezoneId: "Asia/Kolkata" });

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

const alert = (n: number, over: Record<string, unknown> = {}) => ({
  alertId: `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
  source: "RULE",
  ruleId: "00000000-0000-4000-8000-000000000001",
  ruleName: `Theft spike GNT1 #${n}`,
  nodePath: GNT1,
  crimeHeadCd: "PRP_THF",
  observedCount: 7,
  windowFrom: iso(-6 * 3600e3),
  windowTo: iso(18 * 3600e3),
  status: "OPEN",
  acknowledgedBy: null,
  acknowledgedAt: null,
  closedBy: null,
  closedAt: null,
  ruleThreshold: 5,
  ruleWindowMinutes: 1440,
  raisedAt: iso(-30 * 60e3),
  ...over,
});

interface AlertState {
  list: Array<Record<string, unknown>>;
  queries: string[];
  actions: string[];
}

async function alertRoutes(page: Page, initial: Array<Record<string, unknown>>, o: { ackError?: string; actor?: string } = {}): Promise<AlertState> {
  const st: AlertState = { list: [...initial], queries: [], actions: [] };
  await page.route((url) => url.pathname === "/kavach/api/v1/alerts", (route) => {
    const u = new URL(route.request().url());
    st.queries.push(u.search);
    const status = u.searchParams.get("status");
    return json(route, { items: st.list.filter((a) => !status || a.status === status), nextCursor: null });
  });
  await page.route("**/kavach/api/v1/alerts/*/*", (route) => {
    const parts = new URL(route.request().url()).pathname.split("/");
    const action = parts.pop() as string;
    const id = parts.pop() as string;
    st.actions.push(`${action}:${id}`);
    if (action === "acknowledge" && o.ackError) return json(route, { error: o.ackError, message: o.ackError, statusCode: 409 }, 409);
    const a = st.list.find((x) => x.alertId === id)!;
    if (action === "acknowledge") Object.assign(a, { status: "ACKNOWLEDGED", acknowledgedBy: o.actor ?? "sdpo_gnt1", acknowledgedAt: new Date().toISOString() });
    else Object.assign(a, { status: "CLOSED", closedBy: o.actor ?? "sho_ps1", closedAt: new Date().toISOString() });
    return json(route, a);
  });
  return st;
}

test.describe("SCR-007 alerts", () => {
  test("TC-UI-009 / AT-FR011-E07: a new alert arrives through the polite pill (never auto-inserted); acknowledge updates the card in place", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await page.clock.install();
    let st: AlertState = { list: [], queries: [], actions: [] };
    await openScreen(page, FR011_PERSONAS.sdpoGnt1, "alerts", lang, async () => (st = await alertRoutes(page, [alert(1)])));
    const cards = page.locator(".alert-card");
    await expect(cards).toHaveCount(1);
    await expect(page.getByRole("button", { name: L["alerts.status_open"], exact: false }).first()).toHaveAttribute("aria-pressed", "true");
    expect(st.queries[0]).toContain("status=OPEN");
    await expect(cards.first()).toContainText(L["alerts.observed"].replace("{{observed}}", "7").replace("{{threshold}}", "5").replace("{{window}}", L["rules.window_hours"].replace("{{count}}", "24")));
    // 5 FIRs later the rule raises a second alert; the 30 s poll finds it
    st.list.unshift(alert(2, { raisedAt: new Date().toISOString() }));
    await page.clock.fastForward(31000);
    const pill = page.locator(".alerts-pill");
    await expect(pill).toHaveText(L["alerts.new_alerts"].replace("{{count}}", "1"));
    await expect(cards).toHaveCount(1);
    await pill.click();
    await expect(cards).toHaveCount(2);
    const fresh = cards.first();
    await expect(fresh.getByRole("heading", { level: 3 })).toHaveText("Theft spike GNT1 #2");
    await fresh.getByRole("button", { name: L["alerts.acknowledge"] }).click();
    await expect(fresh.locator(".status-badge").first()).toHaveText(L["alerts.status_acknowledged"]);
    await expect(fresh).toContainText(L["alerts.you"]); // "Acknowledged by you, just now"
    await expect(page.locator(".fr-toast")).toHaveText(L["alerts.acknowledged"]);
    expect(st.actions).toEqual([`acknowledge:${alert(2).alertId}`]);
    expect(await smallTargets(page)).toEqual([]);
    expect(await overflowX(page)).toBeLessThanOrEqual(0);
  });

  test("TC-UI-010: SHO PS1 (posted inside the rule area) sees the GNT1 alert and may close it; the confirm dialog focuses Cancel", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    let st: AlertState = { list: [], queries: [], actions: [] };
    await openScreen(page, FR011_PERSONAS.shoPs1, "alerts", lang, async () => (st = await alertRoutes(page, [alert(3)])));
    const card = page.locator(".alert-card").first();
    await expect(card).toBeVisible();
    await expect(page.getByRole("link", { name: L["alerts.manage_rules"] })).toHaveCount(0);
    await card.getByRole("button", { name: L["alerts.close"] }).click();
    const dialog = page.getByRole("alertdialog", { name: L["alerts.close_confirm_title"] });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: L["common.cancel"] })).toBeFocused();
    await dialog.getByRole("button", { name: L["alerts.close"] }).click();
    await expect(dialog).toHaveCount(0);
    await expect(card.locator(".status-badge").first()).toHaveText(L["alerts.status_closed"]);
    await expect(card).toContainText(L["alerts.you"]);
    expect(st.actions).toEqual([`close:${alert(3).alertId}`]);
  });

  test("ALERT_STATUS_INVALID: someone else acknowledged first → toast errors.alert_status_invalid and the list is refreshed", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    let st: AlertState = { list: [], queries: [], actions: [] };
    await openScreen(page, FR011_PERSONAS.spGnt, "alerts", lang, async () => (st = await alertRoutes(page, [alert(4)], { ackError: "ALERT_STATUS_INVALID" })));
    await page.locator(".alert-card").first().getByRole("button", { name: L["alerts.acknowledge"] }).click();
    await expect(page.locator(".fr-toast")).toHaveText(L["errors.alert_status_invalid"]);
    await expect.poll(() => st.queries.length).toBeGreaterThan(1);
  });

  test("filter chips are aria-pressed toggles; Unusual pattern sends source=ANOMALY", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    let st: AlertState = { list: [], queries: [], actions: [] };
    await openScreen(page, FR011_PERSONAS.spGnt, "alerts", lang, async () => (st = await alertRoutes(page, [alert(5)])));
    const anomaly = page.getByRole("button", { name: L["alerts.source_anomaly"], exact: true });
    await expect(anomaly).toHaveAttribute("aria-pressed", "false");
    await anomaly.click();
    await expect(anomaly).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => st.queries.some((q) => q.includes("source=ANOMALY"))).toBe(true);
  });

  test("TC-UI-014 / AT-FR011-E11 (alerts): offline → cached list with its time; Acknowledge and Close disabled", async ({ page, context }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await openScreen(page, FR011_PERSONAS.spGnt, "alerts", lang, () => alertRoutes(page, [alert(6)]));
    await expect(page.locator(".alert-card")).toHaveCount(1);
    await page.route("**/kavach/api/v1/**", (route) => route.abort("internetdisconnected"));
    await context.setOffline(true);
    // leave and come back: the screen reloads from the cache
    await page.evaluate(() => (window.location.hash = "#/alert-rules"));
    await expect(page.locator("#kv-main h1")).toHaveText(L["nav.alert_rules"]);
    await page.evaluate(() => (window.location.hash = "#/alerts"));
    await expect(page.locator("#kv-main h1")).toHaveText(L["nav.alerts"]);
    await expect(page.locator(".fr-stale")).toContainText(L["common.cached_at"].split("{{time}}")[0].trim());
    const card = page.locator(".alert-card").first();
    await expect(card.getByRole("button", { name: L["alerts.acknowledge"] })).toBeDisabled();
    await expect(card.getByRole("button", { name: L["alerts.close"] })).toBeDisabled();
    await context.setOffline(false);
  });
});
