// TS-FR014-E2E-01 — kavach-ui SCR-011 Patrol plans and the SCR-010 patrol renderer on mobile-en / mobile-te / desktop-en
// (TE-PLAYWRIGHT-KAVACH). The kavach-api is mocked IN THE BROWSER with contract-shaped bodies (API-KAV-REC-001..004
// Recommendation, API-KAV-SIGN-002 AiOutput, ENV-API-CORE errors); the real create / sign / issue rules are covered by
// apps/kavach-api recommendations suites. Cases: lld/FR-014-tests.md TC-UI-001..TC-UI-010; acceptance AT-FR014-E01,
// AT-FR014-E02, AT-FR014-E03 (requirements v1.9 R-04 / R-05: the district analyst generates, the SP signs and issues).
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import { FR011_PERSONAS, GNT, LOCALES, openScreen, overflowX, projectLang, smallTargets, type Lang, type Persona } from "./kavach-fixtures";

test.use({ timezoneId: "Asia/Kolkata" });

const ANALYST_GNT: Persona = {
  username: "p-an-gnt",
  displayName: "Analyst Guntur",
  roles: ["ap_analyst", "analyst"],
  scopePaths: [GNT],
  postings: [{ path: GNT, rank: null, rank_level: null, designation: null }],
};
const SP = FR011_PERSONAS.spGnt;
const PS1_CD = "28140001";
const PS9_CD = "28140002";
const OUTPUT_ID = "22222222-2222-4222-8222-222222222222";
const REC_ID = "11111111-1111-4111-8111-111111111111";

// ── IST shift arithmetic (AMB-29), mirroring the app ──
const IST = 19_800_000;
const H = 3_600_000;
function currentShift(now = Date.now()): { shiftDate: string; shift: "MORNING" | "EVENING" | "NIGHT" } {
  const local = new Date(now + IST);
  const h = local.getUTCHours();
  const date = local.toISOString().slice(0, 10);
  if (h >= 6 && h < 14) return { shiftDate: date, shift: "MORNING" };
  if (h >= 14 && h < 22) return { shiftDate: date, shift: "EVENING" };
  if (h >= 22) return { shiftDate: date, shift: "NIGHT" };
  return { shiftDate: addDays(date, -1), shift: "NIGHT" };
}
function addDays(d: string, n: number): string {
  return new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
function shiftEnd(shiftDate: string, shift: string): string {
  const start = { MORNING: 6, EVENING: 14, NIGHT: 22 }[shift] ?? 6;
  return new Date(Date.parse(`${shiftDate}T00:00:00Z`) - IST + (start + 8) * H).toISOString();
}

const cell = (i: number, j: number) => ({ type: "Polygon", coordinates: [[[j / 100, i / 100], [(j + 1) / 100, i / 100], [(j + 1) / 100, (i + 1) / 100], [j / 100, (i + 1) / 100], [j / 100, i / 100]]] });
const REASONS = (n: number, ps: string) => [
  { code: "RECENT_FIRS", count: n, lookbackDays: 56, shift: "EVENING" },
  { code: "TOP_CRIME_HEADS", heads: [{ code: "PRP_THF", count: n - 1 }] },
  { code: "SHIFT_SHARE", share: 0.6 },
  { code: "STATION_STRENGTH", psCd: ps, availableOfficers: ps === PS1_CD ? 8 : 6, availableVehicles: 2 },
];

type Rec = Record<string, unknown> & { recommendationId: string; status: string; areas: Array<Record<string, unknown>> };

function plan(over: Partial<Rec> = {}): Rec {
  const { shiftDate, shift } = currentShift();
  return {
    recommendationId: REC_ID,
    districtPath: GNT,
    shiftDate,
    shift,
    outputId: OUTPUT_ID,
    outputStatus: "PENDING_REVIEW",
    status: "PENDING_SIGNOFF",
    expiresAt: shiftEnd(shiftDate, shift),
    requestedBy: ANALYST_GNT.username,
    areas: [
      { rankNo: 1, psCd: PS1_CD, cellGeom: cell(1630, 8044), predictedRisk: 1.0, beatOfficers: 3, vehicles: 1, originalBeatOfficers: null, originalVehicles: null, reasons: REASONS(6, PS1_CD) },
      { rankNo: 2, psCd: PS1_CD, cellGeom: cell(1630, 8045), predictedRisk: 0.5, beatOfficers: 2, vehicles: 1, originalBeatOfficers: null, originalVehicles: null, reasons: REASONS(4, PS1_CD) },
      { rankNo: 3, psCd: PS9_CD, cellGeom: cell(1631, 8046), predictedRisk: 0.2, beatOfficers: 1, vehicles: 0, originalBeatOfficers: null, originalVehicles: null, reasons: REASONS(2, PS9_CD) },
    ],
    stations: [
      { psCd: PS1_CD, availableOfficers: 8, availableVehicles: 2, allocatedOfficers: 5, allocatedVehicles: 2, isSynthetic: true },
      { psCd: PS9_CD, availableOfficers: 6, availableVehicles: 2, allocatedOfficers: 1, allocatedVehicles: 0, isSynthetic: true },
    ],
    signoff: null,
    issue: null,
    provenance: { datasetProvenance: "synthetic", modelVersionId: "33333333-3333-4333-8333-333333333333", computedAt: new Date().toISOString(), stale: false },
    ...over,
  };
}

const signed = (over: Partial<Rec> = {}): Rec =>
  plan({
    status: "SIGNED",
    outputStatus: "SIGNED_CONCUR",
    signoff: { signoffId: "44444444-4444-4444-8444-444444444444", signerUserId: SP.username, signerRank: "SP", decision: "CONCUR", basis: "Checked last week's theft FIRs; allocation is proportionate.", signedAt: new Date().toISOString() },
    ...over,
  });

interface RecoMock {
  plans: Map<string, Rec>;
  creates: Array<Record<string, unknown>>;
  issues: string[];
  listCalls: URL[];
  /** next create answer (default: a new pending plan) */
  onCreate: (body: Record<string, unknown>) => { status: number; body: unknown; headers?: Record<string, string>; delayMs?: number };
}

const json = (route: Route, status: number, body: unknown, headers: Record<string, string> = {}) =>
  route.fulfill({ status, contentType: "application/json", headers, body: JSON.stringify(body) });
const err = (status: number, code: string, extra: Record<string, unknown> = {}) => ({ error: code, message: code, statusCode: status, ...extra });

async function mockReco(page: Page, plans: Rec[] = []): Promise<RecoMock> {
  const mock: RecoMock = {
    plans: new Map(plans.map((p) => [p.recommendationId, p])),
    creates: [],
    issues: [],
    listCalls: [],
    onCreate: (body) => ({ status: 201, body: plan({ shiftDate: body.shiftDate as string, shift: body.shift as string, expiresAt: shiftEnd(body.shiftDate as string, body.shift as string) }), delayMs: 400 }),
  };
  await page.route(/\/kavach\/api\/v1\/recommendations(\/|\?|$)/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const rest = url.pathname.split("/recommendations")[1].split("/").filter(Boolean);
    if (rest.length === 0 && req.method() === "GET") {
      mock.listCalls.push(url);
      const d = url.searchParams.get("districtPath");
      const date = url.searchParams.get("shiftDate");
      const items = [...mock.plans.values()].filter((p) => (!d || p.districtPath === d) && (!date || p.shiftDate === date));
      return json(route, 200, { items, nextCursor: null });
    }
    if (rest.length === 0 && req.method() === "POST") {
      const body = req.postDataJSON() as Record<string, unknown>;
      mock.creates.push(body);
      const a = mock.onCreate(body);
      if (a.delayMs) await new Promise((r) => setTimeout(r, a.delayMs));
      if (a.status === 201) mock.plans.set((a.body as Rec).recommendationId, a.body as Rec);
      return json(route, a.status, a.body, a.headers);
    }
    const p = mock.plans.get(rest[0]);
    if (!p) return json(route, 404, err(404, "NOT_FOUND"));
    if (rest.length === 1 && req.method() === "GET") return json(route, 200, p);
    if (rest[1] === "issue" && req.method() === "POST") {
      mock.issues.push(rest[0]);
      expect(req.postData() ?? "").toBe(""); // no body: nothing from the client selects an output or sign-off
      if (p.status !== "SIGNED") return json(route, 409, err(409, "RECOMMENDATION_NOT_SIGNED"));
      const issued = { ...p, status: "ISSUED", issue: { issuedBy: SP.username, issuedAt: new Date().toISOString(), signoffId: "44444444-4444-4444-8444-444444444444" } };
      mock.plans.set(p.recommendationId, issued);
      return json(route, 201, issued);
    }
    return json(route, 404, err(404, "NOT_FOUND"));
  });
  return mock;
}

/** SCR-010: the patrol output behind the plan (contract AiOutput) + its sign-off POST. */
async function mockSignoffItem(page: Page, p: Rec): Promise<{ posts: Array<Record<string, unknown>> }> {
  const posts: Array<Record<string, unknown>> = [];
  const item = {
    outputId: OUTPUT_ID,
    app: "kavach",
    outputType: "PATROL_RECOMMENDATION",
    subjectRef: `recommendation:${p.recommendationId}`,
    nodePath: GNT,
    payload: {
      recommendationId: p.recommendationId,
      districtPath: GNT,
      shiftDate: p.shiftDate,
      shift: p.shift,
      modelVersionId: "33333333-3333-4333-8333-333333333333",
      label: "synthetic",
      areas: p.areas.map(({ originalBeatOfficers: _o, originalVehicles: _v, ...a }) => a),
      stations: (p.stations as Array<Record<string, unknown>>).map((s) => ({ psCd: s.psCd, availableOfficers: s.availableOfficers, availableVehicles: s.availableVehicles, isSynthetic: true })),
    },
    explanation: { method: "SHIFT_KDE_GRID", cellDeg: 0.01 },
    sources: [{ kind: "model_version", id: "33333333-3333-4333-8333-333333333333", name: "hotspot_kde", version: "20261201.1" }],
    modelRef: "hotspot_kde@20261201.1",
    requestedBy: ANALYST_GNT.username,
    status: "PENDING_REVIEW",
    expiresAt: p.expiresAt,
    createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    minRankLevel: 4,
    signoff: null,
  };
  await page.route(/\/kavach\/api\/v1\/signoff\/queue/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const rest = url.pathname.split("/queue")[1].split("/").filter(Boolean);
    if (rest.length === 0) return json(route, 200, { items: [item], nextCursor: null, sources: [{ app: "kavach", available: true, error: null, nextCursor: null }] });
    if (rest[1] !== OUTPUT_ID) return json(route, 404, err(404, "NOT_FOUND"));
    if (rest.length === 2) return json(route, 200, item);
    const body = req.postDataJSON() as Record<string, unknown>;
    posts.push(body);
    const signoff = { signoffId: "55555555-5555-4555-8555-555555555555", outputId: OUTPUT_ID, signerUserId: SP.username, signerRank: "SP", signerRankLevel: 4, signerDesignation: "SP Guntur", signerNodePath: GNT, decision: body.decision, modifiedPayload: body.modifiedPayload ?? null, basis: body.basis, signedAt: "2026-12-03T10:15:30.123456Z" };
    return json(route, 201, { signoff, outputStatus: body.decision === "MODIFY" ? "SIGNED_MODIFIED" : "SIGNED_CONCUR" });
  });
  return { posts };
}

const fill = (s: string, vars: Record<string, string | number>) => Object.entries(vars).reduce((acc, [k, v]) => acc.split(`{{${k}}}`).join(String(v)), s);
const T = (info: { project: { name: string } }) => {
  const lang = projectLang(info.project.name) as Lang;
  return { lang, L: LOCALES[lang] };
};
const sticky = (page: Page) => page.locator("[data-testid=reco-actions]");

test.describe("SCR-011 patrol plans", () => {
  test("TC-UI-001 / AT-FR014-E01 (analyst): Generate plan → progress → Pending sign-off with its end-of-shift expiry; no Sign, no Issue", async ({ page }, info) => {
    const { lang, L } = T(info);
    let mock!: RecoMock;
    await openScreen(page, ANALYST_GNT, "recommendations", lang, async () => (mock = await mockReco(page)));
    await expect(page.locator("#kv-main h1")).toHaveText(L["nav.recommendations"]);
    await expect(page.getByRole("heading", { name: L["reco.empty_title"] })).toBeVisible();
    const gen = page.getByRole("button", { name: L["reco.generate"], exact: true });
    await expect(gen).toBeEnabled();
    expect((await gen.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await gen.click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText(fill(L["reco.generate_confirm_body"], { district: lang === "te" ? "గుంటూరు" : "Guntur" }));
    await expect(dialog.getByRole("button", { name: L["common.cancel"] })).toBeFocused();
    await dialog.getByRole("button", { name: L["reco.generate"] }).click();
    await expect(page.getByText(L["reco.generating"])).toBeVisible();
    await expect(page.locator("[data-testid=reco-status]")).toHaveText(L["reco.status.PENDING_SIGNOFF"]);
    await expect(page.getByText(L["reco.sent_for_signoff"])).toBeVisible();
    await expect(page.locator(".reco-signoff")).toContainText(L["reco.pending_note"]);
    await expect(page.locator(".reco-valid")).toContainText(L["reco.valid_until"].split("{{time}}")[0].trim());
    const { shiftDate, shift } = currentShift();
    expect(mock.creates).toEqual([{ districtPath: GNT, shiftDate, shift }]);
    await expect(page.getByRole("link", { name: L["reco.sign"] })).toHaveCount(0);
    await expect(page.getByRole("button", { name: L["reco.issue"] })).toHaveCount(0);
    await expect(page.getByRole("button", { name: L["reco.generate"], exact: true })).toHaveCount(0);
    expect(await overflowX(page)).toBeLessThanOrEqual(0);
  });

  test("AT-FR014-E01 (SP): the plan is read-only with Sign (no Generate control); the queue shows the decision form", async ({ page }, info) => {
    const { lang, L } = T(info);
    await openScreen(page, SP, "recommendations", lang, async () => {
      await mockReco(page, [plan()]);
      await mockSignoffItem(page, plan());
    });
    await expect(page.locator("[data-testid=reco-status]")).toHaveText(L["reco.status.PENDING_SIGNOFF"]);
    await expect(page.getByRole("button", { name: L["reco.generate"], exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: L["reco.issue"] })).toHaveCount(0);
    const sign = sticky(page).getByRole("link", { name: L["reco.sign"] });
    await expect(sign).toHaveAttribute("href", `#/signoff/kavach/${OUTPUT_ID}`);
    expect((await sign.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(page.locator(".reco-signoff")).toContainText(L["reco.pending_note"]);
    await expect(page.locator(".reco-detail__head")).toContainText(fill(L["reco.requested_by"], { name: ANALYST_GNT.username }));
    expect(await smallTargets(page, ".reco-page")).toEqual([]);
    expect(await overflowX(page)).toBeLessThanOrEqual(0);
    await sign.click();
    await expect(page.locator(".decision-card")).toHaveCount(3);
    await expect(page.locator("#signoff-basis")).toBeVisible();
  });

  test("TC-UI-003 (SCR-010): MODIFY above a station's strength → inline reco.validation_strength, submit disabled; within strength → modifiedPayload {areas:[{rankNo, beatOfficers, vehicles}]}", async ({ page }, info) => {
    const { lang, L } = T(info);
    let item!: { posts: Array<Record<string, unknown>> };
    await openScreen(page, SP, `signoff/kavach/${OUTPUT_ID}`, lang, async () => {
      item = await mockSignoffItem(page, plan());
    });
    await expect(page.locator("[data-testid=reco-allocation] tbody tr")).toHaveCount(3);
    await page.locator(".decision-card", { hasText: L["signoff.modify_hint"] }).click();
    const officers1 = page.locator('.reco-modify__row[data-rank="1"] input').first();
    await expect(officers1).toHaveValue("3");
    await officers1.fill("7"); // PS1: 7 + 2 = 9 > 8 available
    await page.locator("#signoff-basis").fill("Checked last week's theft FIRs in GNT1; allocation is proportionate.");
    await expect(page.locator(".reco-modify__totals [role=alert]")).toHaveText(fill(L["reco.validation_strength"], { station: PS1_CD, requested: 9, available: 8 }));
    await expect(page.locator(".sticky-action-bar__primary")).toBeDisabled();
    await officers1.fill("4");
    await expect(page.locator(".reco-modify__totals [role=alert]")).toHaveCount(0);
    await expect(page.locator(".sticky-action-bar__primary")).toBeEnabled();
    await page.locator(".sticky-action-bar__primary").click();
    await page.getByRole("dialog").getByRole("button", { name: L["signoff.confirm_yes"] }).click();
    await expect.poll(() => item.posts.length).toBe(1);
    expect(item.posts[0].decision).toBe("MODIFY");
    expect(item.posts[0].modifiedPayload).toEqual({ areas: [{ rankNo: 1, beatOfficers: 4, vehicles: 1 }, { rankNo: 2, beatOfficers: 2, vehicles: 1 }, { rankNo: 3, beatOfficers: 1, vehicles: 0 }] });
  });

  test("AT-FR014-E02: Issue absent while pending, present once signed; confirmation lists the stations; status becomes Issued", async ({ page }, info) => {
    const { lang, L } = T(info);
    let mock!: RecoMock;
    await openScreen(page, SP, "recommendations", lang, async () => (mock = await mockReco(page, [signed()])));
    await expect(page.locator("[data-testid=reco-status]")).toHaveText(L["reco.status.SIGNED"]);
    await expect(page.locator(".reco-signoff")).toContainText(fill(L["reco.signed_by"], { name: SP.username, rank: "SP", decision: L["reco.decision.CONCUR"] }));
    const issue = sticky(page).getByRole("button", { name: L["reco.issue"] });
    await expect(issue).toBeEnabled();
    await issue.click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText(fill(L["reco.issue_confirm_title"], { count: 2 }));
    await expect(dialog).toContainText(fill(L["reco.issue_confirm_body"], { stations: `${PS1_CD}, ${PS9_CD}` }));
    await expect(dialog.getByRole("button", { name: L["common.cancel"] })).toBeFocused();
    await dialog.getByRole("button", { name: L["reco.issue"] }).click();
    await expect(page.locator("[data-testid=reco-status]")).toHaveText(L["reco.status.ISSUED"]);
    await expect(page.locator("[data-testid=reco-issued-by]")).toContainText(SP.username);
    await expect(page.getByRole("button", { name: L["reco.issue"] })).toHaveCount(0);
    expect(mock.issues).toEqual([REC_ID]);
  });

  test("TC-UI-005 / AT-FR014-E03: ranked areas, risk word + value, 'changed from', x of y totals, reasons, synthetic labels; list view; cards with data-label on mobile", async ({ page }, info) => {
    const { lang, L } = T(info);
    const p = signed({ outputStatus: "SIGNED_MODIFIED" });
    p.areas[0] = { ...p.areas[0], beatOfficers: 4, originalBeatOfficers: 3 };
    await openScreen(page, SP, `recommendations?id=${REC_ID}`, lang, () => mockReco(page, [p]));
    const rows = page.locator("[data-testid=reco-allocation] tbody tr");
    await expect(rows).toHaveCount(3);
    expect(await rows.evaluateAll((els) => els.map((e) => e.getAttribute("data-rank")))).toEqual(["1", "2", "3"]);
    await expect(rows.nth(0)).toContainText(fill(L["reco.risk_level"], { level: L["reco.risk_high"], value: "1.00" }));
    await expect(rows.nth(1)).toContainText(fill(L["reco.risk_level"], { level: L["reco.risk_medium"], value: "0.50" }));
    await expect(rows.nth(2)).toContainText(fill(L["reco.risk_level"], { level: L["reco.risk_low"], value: "0.20" }));
    await expect(rows.nth(0)).toContainText(fill(L["reco.changed_from"], { old: 3 }));
    // reasons are expandable
    const reasonsBtn = rows.nth(0).getByRole("button", { name: new RegExp(L["reco.reasons"]) });
    await expect(reasonsBtn).toHaveAttribute("aria-expanded", "false");
    await reasonsBtn.click();
    await expect(reasonsBtn).toHaveAttribute("aria-expanded", "true");
    await expect(rows.nth(0)).toContainText(fill(L["reco.reason.RECENT_FIRS"], { count: 6, lookbackDays: 56 }));
    await expect(rows.nth(0)).toContainText(fill(L["reco.reason.SHIFT_SHARE"], { percent: 60 }));
    // station totals 'x of y'
    const totals = page.locator("[data-testid=reco-totals]");
    await expect(totals).toContainText(fill(L["reco.strength_used"], { used: 5, available: 8 }));
    await expect(totals).toContainText(fill(L["reco.strength_used"], { used: 1, available: 6 }));
    await expect(totals.locator(".reco-synthetic-strength").first()).toHaveText(L["reco.synthetic_strength"]);
    await expect(page.locator(".reco-head .fr-synthetic")).toContainText(L["common.synthetic"]);
    // map → list view
    await page.getByRole("button", { name: L["common.view_list"] }).click();
    await expect(page.locator("[data-testid=reco-area-list] li")).toHaveCount(3);
    for (const td of await page.locator("[data-testid=reco-allocation] td").all()) expect(await td.getAttribute("data-label")).toBeTruthy();
    if (info.project.name.startsWith("mobile")) await expect(page.locator("[data-testid=reco-allocation] thead")).toBeHidden();
    else await expect(page.locator("[data-testid=reco-allocation] thead")).toBeVisible();
  });

  test("TC-UI-006: analytics down → Alert + Retry; Generate disabled", async ({ page }, info) => {
    const { lang, L } = T(info);
    let mock!: RecoMock;
    await openScreen(page, ANALYST_GNT, "recommendations", lang, async () => {
      mock = await mockReco(page);
      mock.onCreate = () => ({ status: 503, body: err(503, "ANALYTICS_UNAVAILABLE", { reason: "UPSTREAM_DOWN" }), headers: { "retry-after": "30" } });
    });
    await page.getByRole("button", { name: L["reco.generate"], exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: L["reco.generate"] }).click();
    const alert = page.locator(".fr-error");
    await expect(alert).toContainText(L["reco.analytics_down"]);
    await expect(alert.getByRole("button", { name: L["common.retry"] })).toBeVisible();
    await expect(page.getByRole("button", { name: L["reco.generate"], exact: true })).toBeDisabled();
    await alert.getByRole("button", { name: L["common.retry"] }).click();
    await expect.poll(() => mock.creates.length).toBe(2);
    expect(mock.plans.size).toBe(0);
  });

  test("TC-UI-007: an ended shift or a shift 2 days ahead → validation message; Generate disabled", async ({ page }, info) => {
    const { lang, L } = T(info);
    await openScreen(page, ANALYST_GNT, "recommendations", lang, () => mockReco(page));
    const { shiftDate } = currentShift();
    const date = page.locator("#reco-date");
    await date.fill(addDays(shiftDate, -2));
    await expect(page.locator("#reco-shift-problem")).toHaveText(L["reco.validation_shift_past"]);
    await expect(page.getByRole("button", { name: L["reco.generate"], exact: true })).toBeDisabled();
    await date.fill(addDays(shiftDate, 2));
    await expect(page.locator("#reco-shift-problem")).toHaveText(L["reco.validation_shift_future"]);
    await expect(page.getByRole("button", { name: L["reco.generate"], exact: true })).toBeDisabled();
    await date.fill(shiftDate);
    await page.locator(".reco-shift__option", { hasText: L[`reco.shift.${currentShift().shift}`] }).click();
    await expect(page.locator("#reco-shift-problem")).toHaveCount(0);
    await expect(page.getByRole("button", { name: L["reco.generate"], exact: true })).toBeEnabled();
  });

  for (const who of ["sdpoGnt1", "ciGnt1a", "shoPs1"] as const) {
    test(`TC-UI-008: ${who} → PermissionNotice reco.no_access`, async ({ page }, info) => {
      const { lang, L } = T(info);
      await openScreen(page, FR011_PERSONAS[who], "recommendations", lang);
      await expect(page.locator("#kv-main h1")).toHaveText(L["common.no_access_title"]);
      await expect(page.locator(".kv-notice")).toContainText(L["reco.no_access"]);
    });
  }

  test("TC-UI-009: offline → the cached plan stays readable; Issue disabled with the reason", async ({ page, context }, info) => {
    const { lang, L } = T(info);
    await openScreen(page, SP, "recommendations", lang, () => mockReco(page, [signed()]));
    await expect(page.locator("[data-testid=reco-status]")).toHaveText(L["reco.status.SIGNED"]);
    await page.route("**/kavach/api/v1/**", (route) => route.abort("internetdisconnected"));
    await context.setOffline(true);
    await page.evaluate(() => (window.location.hash = "#/alerts"));
    await expect(page.locator("#kv-main h1")).toHaveText(L["nav.alerts"]);
    await page.evaluate(() => (window.location.hash = "#/recommendations"));
    await expect(page.locator("#kv-main h1")).toHaveText(L["nav.recommendations"]);
    await expect(page.locator("[data-testid=reco-status]")).toHaveText(L["reco.status.SIGNED"]);
    await expect(page.locator("[data-testid=reco-allocation] tbody tr")).toHaveCount(3);
    await expect(sticky(page).getByRole("button", { name: L["reco.issue"] })).toBeDisabled();
    await expect(sticky(page)).toContainText(L["common.offline_action_disabled"]);
    await context.setOffline(false);
  });

  test("TC-UI-010: keyboard — shift radios reachable; axe WCAG 2 A/AA 0 serious/critical; 320 px no horizontal overflow", async ({ page }, info) => {
    const { lang, L } = T(info);
    await openScreen(page, SP, "recommendations", lang, () => mockReco(page, [signed()]));
    await expect(page.locator("[data-testid=reco-status]")).toHaveText(L["reco.status.SIGNED"]);
    const radio = page.locator('input[name="reco-shift"]:checked');
    await radio.focus();
    await expect(radio).toBeFocused();
    await page.getByRole("button", { name: L["common.view_list"] }).click();
    const scan = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    const bad = scan.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
    expect(bad).toEqual([]);
    await page.setViewportSize({ width: 320, height: 640 });
    expect(await overflowX(page)).toBeLessThanOrEqual(0);
  });
});
