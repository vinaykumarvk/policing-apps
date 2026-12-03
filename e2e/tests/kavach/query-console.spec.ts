// SCR-002 Query console (TS-FR004-E2E-01; lld/FR-004-tests.md TC-UI-004-01..10; AT-FR004-E01..E07; AC-UX-004..007) on
// mobile-en / mobile-te / desktop-en (TE-PLAYWRIGHT-KAVACH). The kavach-api is mocked in the browser with
// contract-shaped QueryResponse / ApiError bodies (stub LLM provider semantics: no backend, no key, synthetic rows).
import { expect, test, type Page, type Route } from "@playwright/test";
import { LOCALES, PERSONAS, mockKavachApi, projectLang, type Lang, type Persona } from "./kavach-fixtures";

const QUERY_URL = "**/kavach/api/v1/query";
const SQL = "SELECT p.ps_name_en, count(*) AS count FROM cctns.t_fir_registration f JOIN cctns.m_police_station p ON p.ps_cd = f.ps_cd GROUP BY p.ps_name_en ORDER BY count DESC";

function answer(over: Record<string, unknown> = {}) {
  const rows = [
    { ps_name_en: "Guntur PS 14", count: 9 },
    { ps_name_en: "Guntur PS 16", count: 6 },
    { ps_name_en: "Guntur PS 17 with a rather long station name to test wrapping", count: 3 },
  ];
  return {
    queryId: "8b0d8a3e-1d0b-4f7e-9a0e-0d6a3c2b1a01",
    route: "SQL",
    routeReason: "FIXED: SQL only",
    outcome: "ANSWERED",
    answer: "Guntur PS 14 registered the most FIRs (9). Two other stations follow.",
    sql: SQL,
    rows,
    rowCount: rows.length,
    truncated: false,
    rationale: "The query counted FIRs per police station in your jurisdiction and ordered them by count.",
    citations: [],
    trace: [],
    promptVersion: "NL_TO_SQL@1,ANSWER_RATIONALE@1",
    model: "openai:stub-model",
    latencyMs: 2400,
    language: "en",
    dataLabel: "synthetic",
    notices: [],
    ...over,
  };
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

interface Setup { persona?: Persona; history?: Array<Record<string, unknown>> }

async function open(page: Page, lang: Lang, s: Setup = {}) {
  await useLanguage(page, lang);
  await mockKavachApi(page, { persona: s.persona ?? PERSONAS.analyst, signedIn: true });
  await page.route("**/kavach/api/v1/query/history*", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: s.history ?? [], nextCursor: null }) }),
  );
  await page.goto("/kavach/#/query");
}

const fulfillJson = (route: Route, status: number, body: unknown, headers: Record<string, string> = {}) =>
  route.fulfill({ status, contentType: "application/json", headers, body: JSON.stringify(body) });

async function askQuestion(page: Page, L: Record<string, string>, text: string) {
  await page.getByLabel(L["query.input_label"]).fill(text);
  await page.getByRole("button", { name: L["query.ask"], exact: true }).click();
}

const noHorizontalOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.describe("SCR-002 Query console", () => {
  test("TC-UI-004-01 / AT-FR004-E01: answer, route badge, rationale, collapsed SQL equal to the API, rows with data-label, synthetic badge, no overflow", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    let posted: Record<string, unknown> = {};
    await page.route(QUERY_URL, async (route) => {
      posted = JSON.parse(route.request().postData() ?? "{}");
      await fulfillJson(route, 200, answer());
    });
    await expect(page.getByRole("heading", { level: 1, name: L["nav.query"] })).toBeVisible();
    await expect(page.getByText(L["common.synthetic"], { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: L["query.empty_title"] })).toBeVisible();
    await page.getByRole("button", { name: L["query.example_1"] }).click();
    await expect(page.getByLabel(L["query.input_label"])).toHaveValue(L["query.example_1"]);
    await page.getByRole("button", { name: L["query.ask"], exact: true }).click();
    const card = page.locator(".kv-q-card").last();
    await expect(card.getByText(answer().answer)).toBeVisible();
    // focus returns to the question box after the answer (UX handoff SCR-002 accessibility)
    await expect(page.getByLabel(L["query.input_label"])).toBeFocused();
    expect(posted).toMatchObject({ question: L["query.example_1"], route: "AUTO" });
    await expect(card.locator(".kv-q-badge--route")).toHaveText(L["query.route_sql"]);
    await expect(card.getByRole("heading", { name: L["query.rationale"] })).toBeVisible();
    await expect(card.getByText(answer().rationale as string)).toBeVisible();
    const toggle = card.getByRole("button", { name: L["query.show_sql"] });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(card.locator("pre")).toBeHidden();
    await toggle.click();
    await expect(card.getByRole("button", { name: L["query.hide_sql"] })).toHaveAttribute("aria-expanded", "true");
    await expect(card.locator("pre")).toHaveText(SQL);
    await expect(card.locator("pre")).toHaveAttribute("tabindex", "0");
    const cells = card.locator("tbody td");
    await expect(cells).toHaveCount(6);
    for (const td of await cells.all()) expect(await td.getAttribute("data-label")).toBeTruthy();
    await expect(card.locator("caption")).toHaveText(L["query.rows_heading"].replace("{{count}}", "3"));
    expect(await noHorizontalOverflow(page)).toBe(true);
    if ((page.viewportSize()?.width ?? 1280) < 768) {
      // rows are cards on phones: the header row is visually hidden and each cell shows its label
      expect(await card.locator("tbody tr").first().evaluate((tr) => getComputedStyle(tr).display)).toBe("grid");
    }
  });

  test("TC-UI-004-02 / AT-FR004-E02: Telugu question — answer lang matches the response; textarea ≥ 16px", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    await page.route(QUERY_URL, (route) => fulfillJson(route, 200, answer({ language: "te", answer: "గుంటూరు పోలీస్ స్టేషన్ 14లో ఎక్కువ కేసులు (9).", rationale: "స్టేషన్ వారీగా లెక్కించాం." })));
    const box = page.getByLabel(L["query.input_label"]);
    expect(parseFloat(await box.evaluate((el) => getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    await askQuestion(page, L, "గుంటూరులో ఏ స్టేషన్‌లో ఎక్కువ కేసులు?");
    const ans = page.locator(".kv-q-card__answer").last();
    await expect(ans).toHaveAttribute("lang", "te");
    await expect(ans).toHaveText("గుంటూరు పోలీస్ స్టేషన్ 14లో ఎక్కువ కేసులు (9).");
  });

  test("TC-UI-004-03 / AT-FR004-E03 / AC-UX-005: LLM_UNAVAILABLE keeps the question, no SQL/rows/answer; Try again → answer", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    let n = 0;
    const questions: string[] = [];
    await page.route(QUERY_URL, async (route) => {
      questions.push(JSON.parse(route.request().postData() ?? "{}").question);
      n += 1;
      if (n === 1) await fulfillJson(route, 503, { error: "LLM_UNAVAILABLE", message: "The AI service did not respond.", statusCode: 503, details: { queryId: "q1" } }, { "Retry-After": "5" });
      else await fulfillJson(route, 200, answer());
    });
    await askQuestion(page, L, "How many FIRs per station?");
    const alert = page.getByRole("alert").filter({ hasText: L["errors.llm_unavailable"] });
    await expect(alert).toBeVisible();
    await expect(page.locator(".kv-q-bubble__text").last()).toHaveText("How many FIRs per station?");
    await expect(page.locator(".kv-q-card pre, .kv-q-card table, .kv-q-card__answer")).toHaveCount(0);
    await page.getByRole("button", { name: L["query.try_again"] }).click();
    await expect(page.locator(".kv-q-card__answer").last()).toHaveText(answer().answer as string);
    expect(questions).toEqual(["How many FIRs per station?", "How many FIRs per station?"]);
  });

  test("TC-UI-004-04 / AT-FR004-E04 / AC-UX-006: QUERY_REJECTED OUT_OF_SCOPE shows the reason, no rows; Rephrase refills and focuses", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang, { persona: PERSONAS.spGuntur });
    await page.route(QUERY_URL, (route) =>
      fulfillJson(route, 422, { error: "QUERY_REJECTED", reason: "OUT_OF_SCOPE", message: "The question is outside your jurisdiction", statusCode: 422, details: { queryId: "q2" } }),
    );
    await askQuestion(page, L, "Show FIRs in Visakhapatnam");
    const alert = page.getByRole("alert").filter({ hasText: L["errors.query_rejected"] });
    await expect(alert).toBeVisible();
    await expect(alert).toContainText(L["query.reject_reason.OUT_OF_SCOPE"]);
    await expect(page.locator(".kv-q-card table, .kv-q-card pre")).toHaveCount(0);
    await expect(page.getByText("Visakhapatnam PS")).toHaveCount(0);
    await page.getByRole("button", { name: L["query.rephrase"] }).click();
    const box = page.getByLabel(L["query.input_label"]);
    await expect(box).toHaveValue("Show FIRs in Visakhapatnam");
    await expect(box).toBeFocused();
  });

  test("TC-UI-004-05 / AT-FR004-E05: slow answer — Ask disabled; after 8 s 'still working' in the polite live region", async ({ page }, info) => {
    test.setTimeout(60_000);
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    await page.route(QUERY_URL, async (route) => {
      await held;
      await fulfillJson(route, 200, answer());
    });
    await askQuestion(page, L, "A slow question");
    const ask = page.getByRole("button", { name: L["query.ask"], exact: true });
    await expect(ask).toBeDisabled();
    const live = page.locator('[aria-live="polite"][role="status"].kv-q-sr');
    await expect(live).toHaveText(L["query.step_route"]);
    const t0 = Date.now();
    await page.waitForTimeout(6000);
    await expect(live).not.toHaveText(L["query.still_working"]); // not before 8 s
    await expect(live).toHaveText(L["query.still_working"], { timeout: 5000 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(6000);
    await expect(page.locator(".kv-q-card__step")).toHaveText(L["query.still_working"]);
    await page.waitForTimeout(3500);
    await expect(live).toHaveText(L["query.still_working"]); // announced once, not cycled away
    release();
    await expect(page.locator(".kv-q-card__answer").last()).toBeVisible();
  });

  test("TC-UI-004-06 / AT-FR004-E06: truncated result — 200 cards and 'Showing the first 200 of N rows'", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang, { persona: PERSONAS.spGuntur });
    const rows = Array.from({ length: 200 }, (_, i) => ({ fir_id: i + 1, fir_reg_num: `28140014/2024/${String(i + 1).padStart(5, "0")}` }));
    await page.route(QUERY_URL, (route) => fulfillJson(route, 200, answer({ rows, rowCount: 1000, truncated: true, answer: "1000 FIRs match." })));
    await askQuestion(page, L, "All FIRs");
    const card = page.locator(".kv-q-card").last();
    await expect(card.locator("tbody tr")).toHaveCount(200);
    await expect(card.getByText(L["query.rows_truncated"].replace("{{count}}", "1000"))).toBeVisible();
    expect(await noHorizontalOverflow(page)).toBe(true);
  });

  test("TC-UI-004-07 / AT-FR004-E07: offline — banner, Ask disabled with 'Needs a connection', recent questions from cache with a timestamp", async ({ page, context }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    const history = [{ queryId: "8b0d8a3e-1d0b-4f7e-9a0e-0d6a3c2b1a01", question: "Theft FIRs last year", route: "SQL", outcome: "ANSWERED", latencyMs: 2100, createdAt: "2026-12-01T10:00:00.000Z" }];
    await open(page, lang, { history });
    // the history list is cached on the first (online) load
    const isMobile = (page.viewportSize()?.width ?? 1280) < 768;
    if (isMobile) {
      await page.getByRole("button", { name: L["query.recent"] }).click();
      await expect(page.getByRole("dialog").getByText("Theft FIRs last year")).toBeVisible();
      await page.getByRole("button", { name: L["common.close"] }).click();
    } else {
      await expect(page.locator(".kv-q__aside").getByText("Theft FIRs last year")).toBeVisible();
    }
    await page.unroute("**/kavach/api/v1/query/history*");
    await page.route("**/kavach/api/v1/query/history*", (route) => route.abort("internetdisconnected"));
    await context.setOffline(true);
    await expect(page.locator(".kv-offline")).toBeVisible();
    await expect(page.getByRole("button", { name: L["query.ask"], exact: true })).toBeDisabled();
    await expect(page.getByText(L["common.offline_action_disabled"], { exact: true })).toBeVisible();
    const scope = isMobile ? page.getByRole("dialog") : page.locator(".kv-q__aside");
    if (isMobile) await page.getByRole("button", { name: L["query.recent"] }).click();
    await expect(scope.getByText("Theft FIRs last year")).toBeVisible();
    await expect(scope.locator(".kv-q-history__saved")).toBeVisible();
    await context.setOffline(false);
  });

  test("TC-UI-004-08: platform administrator — nav item absent, direct route shows the PermissionNotice", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang, { persona: PERSONAS.admin });
    await expect(page.getByRole("heading", { level: 1, name: L["common.no_access_title"] })).toBeVisible();
    await expect(page.getByLabel(L["query.input_label"])).toHaveCount(0);
    await expect(page.locator(`a[href="#/query"]`)).toHaveCount(0);
  });

  test("TC-UI-004-09: keyboard order — title, history, card (Show SQL), More options, textarea, Ask; SQL <pre> focusable", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang, { history: [{ queryId: "8b0d8a3e-1d0b-4f7e-9a0e-0d6a3c2b1a02", question: "Earlier question", route: "SQL", outcome: "ANSWERED", createdAt: "2026-12-01T10:00:00.000Z" }] });
    await page.route(QUERY_URL, (route) => fulfillJson(route, 200, answer()));
    await askQuestion(page, L, "Keyboard test question");
    await expect(page.locator(".kv-q-card__answer").last()).toBeVisible();
    const order = await page.evaluate(() => {
      const sel = 'a[href], button:not([disabled]), textarea, [tabindex="0"]';
      const main = document.querySelector("#kv-main")!;
      return Array.from(main.querySelectorAll<HTMLElement>(sel))
        .filter((el) => el.offsetParent !== null || el.closest(".kv-q-bar"))
        .map((el) => el.className || el.tagName);
    });
    const idx = (re: RegExp) => order.findIndex((c) => re.test(c));
    const history = idx(/kv-q-history__item|kv-btn--secondary/);
    const showSql = idx(/kv-q-sql__toggle/);
    const more = idx(/kv-q-bar__more/);
    const input = idx(/kv-q-bar__input/);
    const askBtn = idx(/kv-q-bar__ask/);
    expect(history).toBeGreaterThan(-1);
    expect(history).toBeLessThan(showSql);
    expect(showSql).toBeLessThan(more);
    expect(more).toBeLessThan(input);
    expect(input).toBeLessThan(askBtn);
    await page.getByRole("button", { name: L["query.show_sql"] }).click();
    await page.locator(".kv-q-sql__code").focus();
    await expect(page.locator(".kv-q-sql__code")).toBeFocused();
  });

  test("TC-UI-004-10: touch targets at 320 px — every visible button ≥ 44 px high, adjacent gap ≥ 8 px, no horizontal overflow", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await page.setViewportSize({ width: 320, height: 760 });
    await open(page, lang);
    await page.route(QUERY_URL, (route) => fulfillJson(route, 422, { error: "QUERY_REJECTED", reason: "DISALLOWED_FUNCTION", message: "x", statusCode: 422 }));
    await page.getByRole("button", { name: L["query.more_options"] }).click();
    await askQuestion(page, L, "Touch target check");
    await expect(page.getByRole("button", { name: L["query.rephrase"] })).toBeVisible();
    const small = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>("#kv-main button, #kv-main a"))
        .filter((el) => el.offsetParent !== null)
        .map((el) => ({ text: el.textContent?.trim() ?? el.getAttribute("aria-label"), h: el.getBoundingClientRect().height }))
        .filter((x) => x.h < 44),
    );
    expect(small).toEqual([]);
    const gaps = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll<HTMLElement>(".kv-q-seg__btn")).map((b) => b.getBoundingClientRect());
      const out: number[] = [];
      for (let i = 1; i < btns.length; i++) {
        if (Math.abs(btns[i].top - btns[i - 1].top) < 2) out.push(btns[i].left - btns[i - 1].right);
        else out.push(btns[i].top - btns[i - 1].bottom);
      }
      return out;
    });
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(8);
    expect(await noHorizontalOverflow(page)).toBe(true);
  });

  test("RATE_LIMITED disables Ask for Retry-After seconds; INTERNAL_ERROR shows the reference; network failure has its own wording", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    let n = 0;
    await page.route(QUERY_URL, async (route) => {
      n += 1;
      if (n === 1) await fulfillJson(route, 500, { error: "INTERNAL_ERROR", message: "x", statusCode: 500, requestId: "req-77" });
      else if (n === 2) await route.abort("failed");
      else await fulfillJson(route, 429, { error: "RATE_LIMITED", message: "x", statusCode: 429 }, { "Retry-After": "3" });
    });
    await askQuestion(page, L, "First question");
    await expect(page.getByRole("alert").filter({ hasText: "req-77" })).toBeVisible();
    await askQuestion(page, L, "Second question");
    await expect(page.getByRole("alert").filter({ hasText: L["common.network_error"] })).toBeVisible();
    await askQuestion(page, L, "Third question");
    await expect(page.getByRole("alert").filter({ hasText: L["errors.rate_limited"].replace("{{seconds}}", "3") })).toBeVisible();
    const ask = page.getByRole("button", { name: L["query.ask"], exact: true });
    await page.getByLabel(L["query.input_label"]).fill("Fourth question");
    await expect(ask).toBeDisabled();
    await expect(ask).toBeEnabled({ timeout: 6000 });
  });

  test("security review F4: answers are cached per user in sessionStorage only, and sign-out clears them", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await page.route(/\/$/, (route) =>
      route.request().resourceType() === "document" && !route.request().url().includes("/kavach/")
        ? route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>platform</title><h1>platform</h1>" })
        : route.continue(),
    );
    await open(page, lang);
    await page.route(QUERY_URL, (route) => fulfillJson(route, 200, answer()));
    await askQuestion(page, L, "Cache check question");
    await expect(page.locator(".kv-q-card__answer").last()).toBeVisible();
    const stored = await page.evaluate(() => ({
      session: Object.keys(window.sessionStorage).filter((k) => k.startsWith("kavach.query.")),
      local: Object.keys(window.localStorage).filter((k) => k.startsWith("kavach.query.")),
    }));
    expect(stored.local).toEqual([]);
    expect(stored.session).toContain(`kavach.query.${PERSONAS.analyst.username}.answer.${answer().queryId}`);
    await page.locator(".kv-avatar__button").click();
    await page.getByRole("button", { name: L["common.sign_out"] }).click();
    await expect(page).toHaveURL(/127\.0\.0\.1:\d+\/$/);
    const after = await page.evaluate(() => Object.keys(window.sessionStorage).filter((k) => k.startsWith("kavach.query.")));
    expect(after).toEqual([]);
  });

  test("VAL-001: a 2-character question shows the length message and keeps focus; nothing is sent", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    let calls = 0;
    await page.route(QUERY_URL, async (route) => {
      calls += 1;
      await fulfillJson(route, 200, answer());
    });
    await askQuestion(page, L, "ab");
    await expect(page.getByRole("alert").filter({ hasText: L["query.validation_length"] })).toBeVisible();
    await expect(page.getByLabel(L["query.input_label"])).toBeFocused();
    expect(calls).toBe(0);
  });
});
