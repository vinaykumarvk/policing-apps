// TS-FR012-E2E-01 (sign-off queue part) — kavach-ui SCR-009 Sign-off queue and SCR-010 Sign-off detail on
// mobile-en / mobile-te / desktop-en (TE-PLAYWRIGHT-KAVACH). The kavach-api is mocked IN THE BROWSER with
// contract-shaped bodies (API-KAV-SIGN-001..003: SignoffQueue, AiOutput, SignoffResult, ENV-API-CORE errors); the
// real federation, eligibility and DB rules are covered by apps/kavach-api and packages/ai-signoff suites.
// Cases: lld/FR-012-tests.md TC-UI-001..TC-UI-013; acceptance AT-FR012-E01, E02, E03, E04, E05, E09.
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import { LOCALES, animationsSettled, mockKavachApi, projectLang, type Lang, type Persona } from "./kavach-fixtures";

// the recorded panel shows the SERVER time in the officer's zone (IST)
test.use({ timezoneId: "Asia/Kolkata" });

type AppId = "kavach" | "dopams" | "forensic" | "social-media";
const APPS: AppId[] = ["kavach", "dopams", "forensic", "social-media"];

const GNT = "ap.rng_guntur.dst_2814";
const GNT1 = `${GNT}.sdv_281401`;

const IG_R1: Persona = {
  username: "ig_r1",
  displayName: "IG Range 1",
  roles: ["ap_officer", "range_ig"],
  scopePaths: ["ap.rng_guntur"],
  postings: [{ path: "ap.rng_guntur", rank: "IG", rank_level: 5, designation: "Inspector General, Guntur Range" }],
};
const SP_GNT: Persona = {
  username: "sp_gnt",
  displayName: "SP Guntur",
  roles: ["ap_officer", "sp"],
  scopePaths: [GNT],
  postings: [{ path: GNT, rank: "SP", rank_level: 4, designation: "Superintendent of Police, Guntur" }],
};
const SDPO_GNT1: Persona = {
  username: "sdpo_gnt1",
  displayName: "SDPO Guntur 1",
  roles: ["ap_officer", "sdpo"],
  scopePaths: [GNT1],
  postings: [{ path: GNT1, rank: "SDPO", rank_level: 3, designation: "Sub-Divisional Police Officer, Guntur 1" }],
};

interface Item {
  outputId: string;
  app: AppId;
  outputType: string;
  subjectRef: string | null;
  nodePath: string;
  payload: Record<string, unknown>;
  explanation: Record<string, unknown>;
  sources: unknown[];
  modelRef: string;
  requestedBy: string;
  status: string;
  expiresAt: string | null;
  createdAt: string;
  minRankLevel: number;
  signoff: Record<string, unknown> | null;
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const MIN = 60000;
const SERVER_SIGNED_AT = "2026-12-03T10:15:30.123456Z";

function fixtures(): Item[] {
  const base = { subjectRef: null, explanation: {}, sources: [], status: "PENDING_REVIEW", signoff: null, expiresAt: null };
  return [
    {
      ...base,
      outputId: uuid(1),
      app: "kavach",
      outputType: "PATROL_RECOMMENDATION",
      nodePath: GNT,
      payload: {
        recommendationId: "11111111-1111-4111-8111-111111111111",
        districtName: "Guntur",
        shift: "EVENING",
        areas: [
          { areaName: "Cell 1", stationName: "PS Arundelpet", risk: "0.82", officers: 3, vehicles: 1 },
          { areaName: "Cell 2", stationName: "PS Kothapet", risk: "0.64", officers: 2, vehicles: 1 },
        ],
      },
      explanation: { contributions: [{ feature: "theft_7d", contribution: 0.4 }, { feature: "festival", contribution: -0.1 }] },
      sources: [{ type: "FIR", ref: "GNT1-2026-0042" }],
      modelRef: "patrol-alloc@1.0.0",
      requestedBy: "p-an-gnt",
      expiresAt: iso(120 * MIN),
      createdAt: iso(-90 * MIN),
      minRankLevel: 4,
    },
    {
      ...base,
      outputId: uuid(2),
      app: "dopams",
      outputType: "DRAFTED_DOCUMENT",
      nodePath: GNT,
      payload: { title: "Interrogation summary draft", text: "Draft text of the report." },
      modelRef: "llm-draft@2",
      requestedBy: "sp_gnt",
      createdAt: iso(-300 * MIN),
      minRankLevel: 2,
    },
    {
      ...base,
      outputId: uuid(3),
      app: "forensic",
      outputType: "LEGAL_SECTION_SUGGESTION",
      nodePath: `${GNT}.sdv_281402`,
      payload: { sections: [{ act: "BNS", section: "303", title: "Theft" }, { act: "BNS", section: "317", title: "Stolen property" }] },
      explanation: { reasons: ["Seized items match the FIR description"] },
      modelRef: "legal-map@3",
      requestedBy: "p-io-gnt",
      createdAt: iso(-200 * MIN),
      minRankLevel: 2,
    },
    {
      ...base,
      outputId: uuid(4),
      app: "social-media",
      outputType: "RISK_FLAG",
      nodePath: GNT,
      payload: { score: 0.91, personRef: "SM-PERSON-77" },
      modelRef: "sm-risk@1",
      requestedBy: "system:sm-risk",
      createdAt: iso(-100 * MIN),
      minRankLevel: 5,
    },
    {
      ...base,
      outputId: uuid(5),
      app: "kavach",
      outputType: "RISK_FLAG",
      nodePath: GNT1,
      payload: { score: 0.77, personRef: "risk_score:mv1:P-123" },
      modelRef: "risk@1",
      requestedBy: "system:risk-scoring",
      expiresAt: iso(30 * MIN),
      createdAt: iso(-20 * MIN),
      minRankLevel: 4,
    },
  ];
}

type Responder = (item: Item, body: Record<string, unknown>) => { status: number; body: unknown; headers?: Record<string, string> };

interface SignoffMock {
  items: Map<string, Item>;
  unavailable: Set<AppId>;
  queueCalls: URL[];
  itemCalls: number;
  posts: Array<{ app: string; id: string; body: Record<string, unknown> }>;
  /** responders used in order for the next POSTs; when empty the default 201 applies */
  respond: Responder[];
}

function errorBody(status: number, code: string) {
  return { error: code, message: code, statusCode: status };
}

async function mockSignoff(page: Page, persona: Persona, o: { items?: Item[]; unavailable?: AppId[] } = {}): Promise<SignoffMock> {
  const mock: SignoffMock = {
    items: new Map((o.items ?? fixtures()).map((i) => [i.outputId, i])),
    unavailable: new Set(o.unavailable ?? []),
    queueCalls: [],
    itemCalls: 0,
    posts: [],
    respond: [],
  };
  const posting = persona.postings?.[0];
  const json = (route: Route, status: number, body: unknown, headers: Record<string, string> = {}) =>
    route.fulfill({ status, contentType: "application/json", headers, body: JSON.stringify(body) });

  await page.route(/\/kavach\/api\/v1\/signoff\/queue/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const parts = url.pathname.split("/").filter(Boolean); // kavach api v1 signoff queue [app id [signoff]]
    const rest = parts.slice(parts.indexOf("queue") + 1);
    if (rest.length === 0) {
      mock.queueCalls.push(url);
      const only = url.searchParams.get("app") as AppId | null;
      const apps = only ? [only] : APPS;
      const type = url.searchParams.get("outputType");
      const items = [...mock.items.values()]
        .filter((i) => apps.includes(i.app) && !mock.unavailable.has(i.app) && i.status === "PENDING_REVIEW")
        .filter((i) => !type || i.outputType === type)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return json(route, 200, {
        items,
        nextCursor: null,
        sources: apps.map((app) => ({
          app,
          available: !mock.unavailable.has(app),
          error: mock.unavailable.has(app) ? "SIGNOFF_APP_UNAVAILABLE" : null,
          nextCursor: null,
        })),
      });
    }
    const [app, id, action] = rest;
    const item = mock.items.get(id);
    if (!item || item.app !== app) return json(route, 404, errorBody(404, "NOT_FOUND"));
    if (!action && req.method() === "GET") {
      mock.itemCalls += 1;
      return json(route, 200, item);
    }
    if (action === "signoff" && req.method() === "POST") {
      const body = req.postDataJSON() as Record<string, unknown>;
      mock.posts.push({ app, id, body });
      const responder = mock.respond.shift();
      if (responder) {
        const r = responder(item, body);
        return json(route, r.status, r.body, r.headers);
      }
      const decision = String(body.decision);
      const signoff = {
        signoffId: "99999999-0000-4000-8000-000000000001",
        outputId: id,
        signerUserId: persona.username,
        signerRank: posting?.rank ?? "",
        signerRankLevel: posting?.rank_level ?? 0,
        signerDesignation: posting?.designation ?? "",
        signerNodePath: posting?.path ?? "",
        decision,
        modifiedPayload: body.modifiedPayload ?? null,
        basis: String(body.basis),
        signedAt: SERVER_SIGNED_AT,
      };
      const outputStatus = decision === "CONCUR" ? "SIGNED_CONCUR" : decision === "MODIFY" ? "SIGNED_MODIFIED" : "REJECTED";
      mock.items.set(id, { ...item, status: outputStatus, signoff });
      return json(route, 201, { signoff, outputStatus });
    }
    return json(route, 404, errorBody(404, "NOT_FOUND"));
  });
  return mock;
}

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

async function open(page: Page, lang: Lang, persona: Persona, hash = "#/signoff", o: { items?: Item[]; unavailable?: AppId[] } = {}): Promise<SignoffMock> {
  await useLanguage(page, lang);
  await mockKavachApi(page, { persona, signedIn: true });
  const mock = await mockSignoff(page, persona, o);
  await page.goto(`/kavach/${hash}`);
  return mock;
}

const fill = (s: string, vars: Record<string, string | number>) => Object.entries(vars).reduce((acc, [k, v]) => acc.replace(`{{${k}}}`, String(v)), s);
const VALID_BASIS = "Checked last week's theft FIRs in GNT1; allocation is proportionate.";
const TELUGU_BASIS = "గత వారం దొంగతనం కేసులను పరిశీలించాను, కేటాయింపు సరైనదే.";

function L(info: { project: { name: string } }) {
  const lang = projectLang(info.project.name);
  return { lang, L: LOCALES[lang] };
}

const card = (page: Page, id: string) => page.locator(`a.queue-card[data-output-id="${id}"]`);
const primary = (page: Page) => page.locator(".sticky-action-bar__primary");

test.describe("SCR-009 sign-off queue", () => {
  test("TC-UI-001: items from 4 apps sorted by expiry then age; app chips with counts; patrol countdown; nothing preselected", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    await open(page, lang, IG_R1);
    await expect(page.getByRole("heading", { level: 1, name: T["queue.title"] })).toBeVisible();
    await expect(page.locator("a.queue-card")).toHaveCount(5);
    const order = await page.locator("a.queue-card").evaluateAll((els) => els.map((e) => e.getAttribute("data-output-id")));
    // expiring first (30 min, then 2 h), then the rest oldest first
    expect(order).toEqual([uuid(5), uuid(1), uuid(2), uuid(3), uuid(4)]);
    const chips = page.locator(".filter-chip");
    await expect(chips).toHaveCount(5);
    await expect(chips.nth(0)).toHaveAttribute("aria-pressed", "true");
    await expect(chips.nth(0)).toContainText("5");
    await expect(chips.nth(1)).toContainText(T["queue.app.kavach"]);
    await expect(chips.nth(1)).toContainText("2");
    await expect(chips.nth(2)).toContainText("1");
    const expiresPrefix = T["queue.expires_in"].split("{{time}}")[0];
    await expect(card(page, uuid(1)).locator(".signoff-countdown")).toContainText(expiresPrefix.trim() || T["queue.expires_in"].replace("{{time}}", "").trim());
    await expect(page.locator(".signoff-count")).toHaveText(fill(T["queue.count"], { count: 5 }));
    // app chip filters through the server (app=forensic)
    await chips.nth(3).click();
    await expect(chips.nth(3)).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("a.queue-card")).toHaveCount(1);
    expect(page.url()).toContain("#/signoff");
    await chips.nth(0).click();
    await card(page, uuid(1)).click();
    await expect(page.locator(".decision-card")).toHaveCount(3);
    await expect(page.locator("input[type=radio]:checked")).toHaveCount(0);
    await expect(page.locator("#signoff-basis")).toHaveValue("");
  });

  test("TC-UI-002 / AT-FR012-32: one app down → warning banner (role=status) with Retry; the empty state keeps the banner", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    const mock = await open(page, lang, IG_R1, "#/signoff", { unavailable: ["dopams"] });
    const banner = page.locator(".signoff-unavailable");
    await expect(banner).toHaveAttribute("role", "status");
    await expect(banner).toContainText(fill(T["queue.app_unavailable"], { app: T["queue.app.dopams"] }));
    await expect(page.locator(".filter-chip").nth(2)).toContainText(T["queue.unavailable"]);
    await expect(page.locator("a.queue-card")).toHaveCount(4);
    // Retry refetches that source only
    mock.unavailable.delete("dopams");
    await banner.getByRole("button", { name: T["common.retry"] }).click();
    await expect(page.locator("a.queue-card")).toHaveCount(5);
    await expect(page.locator(".signoff-unavailable")).toHaveCount(0);
    expect(mock.queueCalls.at(-1)?.searchParams.get("app")).toBe("dopams");
  });

  test("TC-UI-002: empty queue with an unavailable app still shows the banner (not 'all clear' only)", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    await open(page, lang, IG_R1, "#/signoff", { items: [], unavailable: ["forensic"] });
    await expect(page.getByRole("heading", { name: T["queue.empty_title"] })).toBeVisible();
    await expect(page.locator(".signoff-unavailable")).toContainText(fill(T["queue.app_unavailable"], { app: T["queue.app.forensic"] }));
  });

  test("TC-UI-003 / AT-FR012-E02: as requester own request and above-rank items are view-only; detail opens without a form", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    await open(page, lang, SP_GNT);
    await expect(card(page, uuid(2))).toContainText(T["queue.own_request"]);
    await expect(card(page, uuid(4))).toContainText(fill(T["queue.rank_view_only"], { rank: T["rank.5"] }));
    await expect(card(page, uuid(1))).not.toContainText(T["queue.own_request"]);
    for (const id of [uuid(2), uuid(4)]) {
      await card(page, id).click();
      await expect(page.locator("#signoff-detail-heading")).toBeVisible();
      await expect(page.locator("[data-testid=signoff-reason]")).toBeVisible();
      await expect(page.locator("input[type=radio], #signoff-basis")).toHaveCount(0);
      await expect(primary(page)).toHaveCount(0);
      await page.getByRole("link", { name: T["detail.back"] }).click();
    }
  });

  test("TC-UI-003: SDPO — district patrol plan not eligible, sub-division risk flag needs SP/CP — both view-only", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    await open(page, lang, SDPO_GNT1);
    await expect(card(page, uuid(1))).toContainText(T["signoff.not_eligible"]);
    await expect(card(page, uuid(5))).toContainText(fill(T["queue.rank_view_only"], { rank: T["rank.4"] }));
    await card(page, uuid(5)).click();
    await expect(page.locator("[data-testid=signoff-reason]")).toContainText(fill(T["queue.rank_view_only"], { rank: T["rank.4"] }));
    await expect(page.locator("input[type=radio]")).toHaveCount(0);
  });
});

test.describe("SCR-010 sign-off detail and decision", () => {
  test("TC-UI-004 / AT-FR012-E01: nothing preselected; submit enabled only by decision + valid basis; label follows decision; body has no time/rank/node; server result shown", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    const mock = await open(page, lang, IG_R1, `#/signoff/kavach/${uuid(1)}`);
    await expect(page.locator("#signoff-detail-heading")).toBeVisible();
    await expect(page.locator("input[type=radio]:checked")).toHaveCount(0);
    await expect(page.locator("#signoff-basis")).toHaveValue("");
    await expect(primary(page)).toBeDisabled();
    await page.locator(".decision-card", { hasText: T["signoff.concur"] }).first().click();
    await expect(primary(page)).toHaveText(T["signoff.submit_concur"]);
    await expect(primary(page)).toBeDisabled();
    await page.locator("#signoff-basis").fill("Too short note");
    await expect(primary(page)).toBeDisabled();
    await page.locator("#signoff-basis").fill("Approvedwithoutcomment12");
    await expect(primary(page)).toBeDisabled();
    await page.locator("#signoff-basis").fill(VALID_BASIS);
    await expect(primary(page)).toBeEnabled();
    await page.locator(".decision-card", { hasText: T["signoff.reject"] }).click();
    await expect(primary(page)).toHaveText(T["signoff.submit_reject"]);
    await page.locator(".decision-card", { hasText: T["signoff.concur_hint"] }).click();
    await expect(primary(page)).toHaveText(T["signoff.submit_concur"]);
    await primary(page).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(T["signoff.confirm_title"]);
    await expect(dialog.getByRole("button", { name: T["common.cancel"] })).toBeFocused();
    await dialog.getByRole("button", { name: T["signoff.confirm_yes"] }).click();
    await expect(page.getByRole("heading", { name: T["signoff.recorded"] })).toBeFocused();
    expect(mock.posts).toHaveLength(1);
    expect(mock.posts[0].app).toBe("kavach");
    expect(Object.keys(mock.posts[0].body).sort()).toEqual(["basis", "decision"]);
    expect(mock.posts[0].body).toEqual({ decision: "CONCUR", basis: VALID_BASIS });
    const detail = page.locator("[data-testid=signoff-recorded-detail]");
    await expect(detail).toContainText("ig_r1");
    await expect(detail).toContainText("IG");
    await expect(detail).toContainText(IG_R1.postings![0].designation!);
    // server time (2026-12-03 10:15:30Z) rendered in the UI locale (IST = 15:45:30), never the client clock
    await expect(detail).toContainText(/15:45:30|3:45:30/);
    await expect(page.locator("[data-testid=signoff-status]")).toHaveText(T["detail.status.SIGNED_CONCUR"]);
    await expect(page.getByRole("status").filter({ hasText: T["signoff.recorded"] })).toBeVisible();
  });

  test("TC-UI-005 / AT-FR012-E05: Telugu basis (two words ≥ 3 letters, ≥ 20 chars) accepted end to end", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    const mock = await open(page, lang, IG_R1, `#/signoff/kavach/${uuid(1)}`);
    await page.locator(".decision-card", { hasText: T["signoff.concur_hint"] }).click();
    await page.locator("#signoff-basis").fill(TELUGU_BASIS);
    await expect(page.locator("#signoff-basis")).toHaveAttribute("lang", lang);
    await expect(page.locator("#signoff-basis-counter")).toContainText(T["signoff.basis_met"]);
    await expect(primary(page)).toBeEnabled();
    await primary(page).click();
    await page.getByRole("dialog").getByRole("button", { name: T["signoff.confirm_yes"] }).click();
    await expect(page.getByRole("heading", { name: T["signoff.recorded"] })).toBeVisible();
    expect(mock.posts[0].body.basis).toBe(TELUGU_BASIS);
  });

  test("TC-UI-006 / AT-FR012-E03: 503 AI_SIGNOFF_WRITE_FAILED → alert in the decision section, form kept, still pending; Try again records", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    const mock = await open(page, lang, IG_R1, `#/signoff/kavach/${uuid(1)}`);
    mock.respond.push(() => ({ status: 503, body: errorBody(503, "AI_SIGNOFF_WRITE_FAILED"), headers: { "retry-after": "5" } }));
    await page.locator(".decision-card", { hasText: T["signoff.reject_hint"] }).click();
    await page.locator("#signoff-basis").fill(VALID_BASIS);
    await primary(page).click();
    await page.getByRole("dialog").getByRole("button", { name: T["signoff.confirm_yes"] }).click();
    const alert = page.locator(".signoff-section--decision [role=alert]");
    await expect(alert).toHaveText(T["errors.ai_signoff_write_failed"]);
    await expect(page.locator("input[type=radio][value=REJECT]")).toBeChecked();
    await expect(page.locator("#signoff-basis")).toHaveValue(VALID_BASIS);
    await expect(page.locator("[data-testid=signoff-status]")).toHaveText(T["detail.status.PENDING_REVIEW"]);
    await expect.poll(() => mock.itemCalls).toBeGreaterThanOrEqual(2); // one refetch after the 5xx
    await primary(page).click();
    await page.getByRole("dialog").getByRole("button", { name: T["signoff.confirm_yes"] }).click();
    await expect(page.getByRole("heading", { name: T["signoff.recorded"] })).toBeVisible();
    expect(mock.posts).toHaveLength(2);
  });

  test("TC-UI-007 / AT-FR012-E09: someone else signs first (409 AI_SIGNOFF_NOT_PENDING) → recorded sign-off read-only + 'Your unsent note'", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    const mock = await open(page, lang, IG_R1, `#/signoff/kavach/${uuid(1)}`);
    mock.respond.push((item) => {
      mock.items.set(item.outputId, {
        ...item,
        status: "SIGNED_CONCUR",
        signoff: {
          signoffId: "99999999-0000-4000-8000-000000000002",
          outputId: item.outputId,
          signerUserId: "sp_gnt",
          signerRank: "SP",
          signerRankLevel: 4,
          signerDesignation: "Superintendent of Police, Guntur",
          signerNodePath: GNT,
          decision: "CONCUR",
          modifiedPayload: null,
          basis: "Verified the hotspot cells against beat records.",
          signedAt: SERVER_SIGNED_AT,
        },
      });
      return { status: 409, body: errorBody(409, "AI_SIGNOFF_NOT_PENDING") };
    });
    await page.locator(".decision-card", { hasText: T["signoff.concur_hint"] }).click();
    await page.locator("#signoff-basis").fill(VALID_BASIS);
    await primary(page).click();
    await page.getByRole("dialog").getByRole("button", { name: T["signoff.confirm_yes"] }).click();
    await expect(page.getByRole("heading", { name: T["signoff.recorded"] })).toBeVisible();
    await expect(page.locator(".signoff-recorded")).toContainText(T["errors.ai_signoff_not_pending"]);
    await expect(page.locator("[data-testid=signoff-recorded-detail]")).toContainText("sp_gnt");
    await expect(page.locator("input[type=radio], #signoff-basis")).toHaveCount(0);
    const note = page.locator("details.signoff-unsent");
    await note.locator("summary").click();
    await expect(note).toContainText(T["detail.unsent_note"]);
    await expect(note).toContainText(VALID_BASIS);
  });

  test("TC-UI-008 / AT-FR012-E09: expired patrol plan is read-only with a link to generate a new plan (SCR-011)", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    const items = fixtures();
    items[0] = { ...items[0], expiresAt: iso(-5 * MIN) };
    await open(page, lang, IG_R1, `#/signoff/kavach/${uuid(1)}`, { items });
    const panel = page.locator("[data-testid=signoff-expired]");
    await expect(panel).toContainText(T["errors.ai_signoff_expired"]);
    await expect(panel.getByRole("link", { name: T["detail.new_plan"] })).toHaveAttribute("href", "#/recommendations?id=11111111-1111-4111-8111-111111111111");
    await expect(page.locator("input[type=radio], #signoff-basis")).toHaveCount(0);
  });

  test("TC-UI-009 / AT-FR012-E04: phone with the keyboard open (360×400) — sticky bar visible, safe-area padding, 48 px full-width primary, 16 px textarea", async ({ page }, info) => {
    // every project: the 360×400 viewport puts even the desktop project into the phone layout (< 48rem)
    const { lang, L: T } = L(info);
    await open(page, lang, IG_R1, `#/signoff/kavach/${uuid(1)}`);
    await page.setViewportSize({ width: 360, height: 400 });
    await page.locator(".decision-card", { hasText: T["signoff.concur_hint"] }).click();
    await page.locator("#signoff-basis").focus();
    const bar = page.locator("[data-testid=sticky-action-bar]");
    await expect(bar).toBeInViewport();
    const box = await bar.boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(400 + 1);
    const metrics = await page.evaluate(() => {
      const barEl = document.querySelector(".sticky-action-bar") as HTMLElement;
      const btn = document.querySelector(".sticky-action-bar__primary") as HTMLElement;
      const ta = document.querySelector("#signoff-basis") as HTMLElement;
      const rules: string[] = [];
      for (const sheet of Array.from(document.styleSheets)) {
        try {
          for (const r of Array.from(sheet.cssRules)) if (r.cssText.startsWith(".sticky-action-bar {")) rules.push(r.cssText);
        } catch {
          /* cross-origin sheet */
        }
      }
      return {
        position: getComputedStyle(barEl).position,
        paddingBottom: parseFloat(getComputedStyle(barEl).paddingBottom),
        btnHeight: btn.getBoundingClientRect().height,
        btnWidth: btn.getBoundingClientRect().width,
        barInner: barEl.clientWidth - parseFloat(getComputedStyle(barEl).paddingLeft) - parseFloat(getComputedStyle(barEl).paddingRight),
        taFont: parseFloat(getComputedStyle(ta).fontSize),
        rules,
      };
    });
    expect(metrics.position).toBe("sticky");
    expect(metrics.paddingBottom).toBeGreaterThanOrEqual(16);
    expect(metrics.rules.join(" ")).toContain("env(safe-area-inset-bottom)");
    expect(metrics.btnHeight).toBeGreaterThanOrEqual(48);
    expect(Math.abs(metrics.btnWidth - metrics.barInner)).toBeLessThanOrEqual(1);
    expect(metrics.taFont).toBeGreaterThanOrEqual(16);
  });

  test("TC-UI-010: domain item names the owning-app action (signoff.applies_action)", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    await open(page, lang, IG_R1, `#/signoff/forensic/${uuid(3)}`);
    await expect(page.locator(".signoff-section--decision")).toContainText(
      fill(T["signoff.applies_action"], { action: T["signoff.action.LEGAL_SECTION_SUGGESTION"], app: T["queue.app.forensic"] }),
    );
    // MODIFY is offered for legal-section suggestions; at least one change is required
    await page.locator(".decision-card", { hasText: T["signoff.modify_hint"] }).click();
    await page.locator("#signoff-basis").fill(VALID_BASIS);
    await expect(primary(page)).toBeDisabled();
    await page.locator(".signoff-modify input[type=checkbox]").nth(1).uncheck();
    await expect(primary(page)).toHaveText(T["signoff.submit_modify"]);
    await expect(primary(page)).toBeEnabled();
  });

  test("TC-UI-011: offline — queue stays with the saved-data banner; submit disabled with common.offline_action_disabled", async ({ page, context }, info) => {
    const { lang, L: T } = L(info);
    const mock = await open(page, lang, IG_R1);
    await expect(page.locator("a.queue-card")).toHaveCount(5);
    await card(page, uuid(1)).click();
    await expect(page.locator("#signoff-detail-heading")).toBeVisible();
    await page.locator(".decision-card", { hasText: T["signoff.concur_hint"] }).click();
    await page.locator("#signoff-basis").fill(VALID_BASIS);
    await expect(primary(page)).toBeEnabled();
    await context.setOffline(true);
    await expect(page.locator(".kv-offline")).toBeVisible();
    await expect(primary(page)).toBeDisabled();
    await expect(page.locator(".sticky-action-bar")).toContainText(T["common.offline_action_disabled"]);
    await expect(page.locator("#signoff-basis")).toHaveValue(VALID_BASIS);
    await page.getByRole("link", { name: T["detail.back"] }).click();
    await expect(page.locator("a.queue-card")).toHaveCount(5); // cached list shown offline
    expect(mock.posts).toHaveLength(0);
    await context.setOffline(false);
  });

  test("TC-UI-012: keyboard only — Back, decision radios, basis, submit; ConfirmDialog focuses Cancel; Esc closes; focus returns", async ({ page }, info) => {
    const { lang, L: T } = L(info);
    await open(page, lang, IG_R1, `#/signoff/kavach/${uuid(1)}`);
    const back = page.getByRole("link", { name: T["detail.back"] });
    await back.focus();
    await page.keyboard.press("Tab");
    await expect(page.locator("input[type=radio][value=CONCUR]")).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.locator("input[type=radio][value=CONCUR]")).toBeChecked();
    await page.keyboard.press("Tab");
    await expect(page.locator("#signoff-basis")).toBeFocused();
    await page.keyboard.type(VALID_BASIS);
    await page.keyboard.press("Tab");
    await expect(primary(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog").getByRole("button", { name: T["common.cancel"] })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(primary(page)).toBeFocused();
  });
});

test.describe("TC-UI-013 accessibility and layout (SCR-009/010)", () => {
  async function blocking(page: Page): Promise<string[]> {
    await animationsSettled(page);
    const scan = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    return scan.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id} (${v.impact}) on ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
  }

  async function smallTargets(page: Page): Promise<string[]> {
    return page.evaluate(() => {
      const root = document.querySelector(".signoff-page");
      if (!root) return ["no .signoff-page"];
      const out: string[] = [];
      root.querySelectorAll("a, button, select, textarea, input:not([type=radio]):not([type=checkbox]), label.decision-card, label.signoff-check, summary").forEach((el) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return; // not rendered
        if (r.height < 44 - 0.5) out.push(`${el.tagName.toLowerCase()}.${(el as HTMLElement).className} ${Math.round(r.height)}px`);
      });
      return out;
    });
  }

  test("axe 0 serious/critical on the queue and the detail form; targets ≥ 2.75rem; no horizontal overflow at 320 px", async ({ page }, info) => {
    const { lang } = L(info);
    await open(page, lang, IG_R1);
    await expect(page.locator("a.queue-card")).toHaveCount(5);
    expect(await blocking(page)).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);
    await card(page, uuid(1)).click();
    await expect(page.locator("#signoff-detail-heading")).toBeVisible();
    await page.locator(".decision-card").first().click();
    expect(await blocking(page)).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);
    await page.setViewportSize({ width: 320, height: 700 });
    for (const hash of [`#/signoff/kavach/${uuid(1)}`, "#/signoff"]) {
      await page.evaluate((h) => {
        window.location.hash = h;
      }, hash);
      await expect(page.locator(".signoff-page")).toBeVisible();
      await page.waitForTimeout(200);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `horizontal overflow on ${hash}`).toBeLessThanOrEqual(0);
    }
  });
});
