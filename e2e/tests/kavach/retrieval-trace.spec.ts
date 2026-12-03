// SCR-003 Retrieval trace drawer + SCR-002 citations / notices (TS-FR005-E2E-01; lld/FR-005-tests.md TC-UI-005-01..06;
// AT-FR005-E01..E03; AC-UX-008) on mobile-en / mobile-te / desktop-en (TE-PLAYWRIGHT-KAVACH). The kavach-api is mocked
// in the browser with contract-shaped QueryResponse / Citation / DocumentExcerpt / ApiError bodies (no backend).
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { LOCALES, PERSONAS, mockKavachApi, projectLang, type Lang } from "./kavach-fixtures";

const QUERY_URL = "**/kavach/api/v1/query";
const QID = "5f0c3a52-8d7e-4f1b-9b55-2a6f0e4c7d10";
const DOC1 = "0d4f7e0a-11aa-4c3e-8f00-000000000001";
const DOC2 = "0d4f7e0a-11aa-4c3e-8f00-000000000002";
const CH1 = "7a1e0c2b-22bb-4d4f-9a11-000000000001";
const CH2 = "7a1e0c2b-22bb-4d4f-9a11-000000000002";
const LONG = `${"Section 154 requires the officer in charge to record every information relating to a cognizable offence. ".repeat(12)}`.slice(0, 1200);

function fmt(s: string, vars: Record<string, string | number>): string {
  return s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ""));
}

function citations(over: { long?: boolean } = {}) {
  return [
    { n: 1, documentId: DOC1, chunkId: CH1, title: "AP Police Manual — Investigation", page: 12, excerpt: over.long ? LONG : "Every FIR must be registered without delay." },
    { n: 2, documentId: DOC2, chunkId: CH2, title: "SOP: Theft cases", page: 4, excerpt: over.long ? LONG : "Visit the scene within 24 hours of the report." },
  ];
}

const TRACE = [
  { step: "ROUTE", startedAt: "2026-12-03T10:00:00.000Z", durationMs: 300, detail: { route: "BOTH", reason: "USER_FORCED", rule: "USER_FORCED" } },
  { step: "DICTIONARY", startedAt: "2026-12-03T10:00:00.300Z", durationMs: 100 },
  { step: "MASK", startedAt: "2026-12-03T10:00:00.400Z", durationMs: 50 },
  { step: "RETRIEVE", startedAt: "2026-12-03T10:00:00.450Z", durationMs: 700, detail: { sources: [{ chunkId: CH1 }, { chunkId: CH2 }] } },
  { step: "NL_TO_SQL", startedAt: "2026-12-03T10:00:01.150Z", durationMs: 2400 },
  { step: "VALIDATE", startedAt: "2026-12-03T10:00:03.550Z", durationMs: 20 },
  { step: "EXECUTE", startedAt: "2026-12-03T10:00:03.570Z", durationMs: 180, detail: { rowCount: 3 } },
  { step: "RATIONALE", startedAt: "2026-12-03T10:00:03.750Z", durationMs: 900 },
  { step: "DOCS_ANSWER", startedAt: "2026-12-03T10:00:04.650Z", durationMs: 1100, detail: { cited: [CH1, CH2] } },
];

function answer(over: Record<string, unknown> = {}) {
  return {
    queryId: QID,
    route: "BOTH",
    routeReason: "USER_FORCED",
    outcome: "ANSWERED",
    answer: "Register the FIR at once [1] and visit the scene within a day [2]. Older guidance [7] is not cited.",
    sql: "SELECT count(*) AS count FROM cctns.t_fir_registration",
    rows: [{ count: 3 }],
    rowCount: 1,
    truncated: false,
    rationale: "Counted FIRs in your jurisdiction.",
    citations: citations(),
    trace: TRACE,
    promptVersion: "NL_TO_SQL@1,DOCS_ANSWER@1",
    model: "openai:stub-model",
    latencyMs: 5750,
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

/** Keyboard activation (the sticky question bar and the fixed bottom nav may cover a card button on a short phone). */
async function activate(target: Locator): Promise<void> {
  await target.focus();
  await target.press("Enter");
}

const fulfillJson = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function openWithAnswer(page: Page, lang: Lang, body: Record<string, unknown> = answer()) {
  const L = LOCALES[lang];
  await useLanguage(page, lang);
  await mockKavachApi(page, { persona: PERSONAS.analyst, signedIn: true });
  await page.route(QUERY_URL, (route) => fulfillJson(route, 200, body));
  await page.goto("/kavach/#/query");
  await page.getByLabel(L["query.input_label"]).fill("How should theft cases be handled?");
  await page.getByRole("button", { name: L["query.ask"], exact: true }).click();
  await expect(page.locator(".kv-q-card__answer").last()).toBeVisible();
}

/** CSS rule text for a selector (to prove a safe-area inset is part of the rule; env() resolves to 0 in the browser). */
async function ruleText(page: Page, selector: string): Promise<string> {
  return page.evaluate((sel) => {
    const out: string[] = [];
    const walk = (rules: CSSRuleList) => {
      for (const r of Array.from(rules)) {
        if (r instanceof CSSStyleRule && r.selectorText.split(",").map((s) => s.trim()).includes(sel)) out.push(r.cssText);
        else if ("cssRules" in r && (r as CSSGroupingRule).cssRules) walk((r as CSSGroupingRule).cssRules);
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        walk(sheet.cssRules);
      } catch {
        /* cross-origin sheet */
      }
    }
    return out.join("\n");
  }, selector);
}

test.describe("SCR-003 Retrieval trace drawer", () => {
  test("TC-UI-005-01 / AT-FR005-E01 / AC-UX-008: citation [2] opens the drawer at source 2; Esc returns focus; Back closes", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await openWithAnswer(page, lang);
    const answerP = page.locator(".kv-q-card__answer").last();
    // only resolvable markers become buttons; [7] stays plain text
    await expect(answerP.locator("button")).toHaveCount(2);
    await expect(answerP).toContainText("[7]");
    const cite2 = page.getByRole("button", { name: fmt(L["query.citation_aria"], { n: 2, title: "SOP: Theft cases", page: 4 }) });
    const box = await cite2.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    await cite2.focus();
    await page.keyboard.press("Enter");

    const dialog = page.getByRole("dialog", { name: L["trace.title"] });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    const heading = dialog.locator("#src-2");
    await expect(heading).toBeFocused();
    await expect(heading).toContainText("SOP: Theft cases");
    const source2 = dialog.locator(".kv-trace__source").filter({ has: page.locator("#src-2") });
    await expect(source2).toContainText(fmt(L["trace.page"], { page: 4 }));
    await expect(source2).toContainText("Visit the scene within 24 hours of the report.");
    expect(page.url()).toContain(`trace=${QID}`);
    expect(page.url()).toContain("source=2");

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(cite2).toBeFocused();
    expect(page.url()).not.toContain("trace=");

    // drawer state lives in the URL: Back closes it
    await activate(cite2);
    await expect(dialog).toBeVisible();
    await page.goBack();
    await expect(dialog).toBeHidden();
    expect(page.url()).not.toContain("trace=");
  });

  test("TC-UI-005-02 / AT-FR005-E02: on a phone the trace is a bottom sheet with route, ordered steps and durations in text, sources", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await page.setViewportSize({ width: 360, height: 640 });
    await openWithAnswer(page, lang);
    await activate(page.getByRole("button", { name: L["query.view_trace"] }).last());
    const dialog = page.getByRole("dialog", { name: L["trace.title"] });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: L["trace.title"] })).toBeFocused();
    await page.waitForTimeout(300); // sheet enter animation (200 ms)
    const b = (await dialog.boundingBox())!;
    expect(Math.abs(b.y + b.height - 640)).toBeLessThanOrEqual(1); // anchored to the bottom
    expect(b.height).toBeLessThanOrEqual(0.9 * 640 + 1);
    expect(await dialog.evaluate((el) => getComputedStyle(el).overflowY)).toBe("auto");
    expect(await dialog.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true); // content scrolls inside

    // route + reason
    await expect(dialog.getByRole("heading", { name: L["trace.route"] })).toBeVisible();
    await expect(dialog.locator(".kv-q-badge--route")).toHaveText(L["query.route_both"]);
    await expect(dialog).toContainText(L["trace.route_reason.USER_FORCED"]);
    // ordered steps, durations as text
    const steps = dialog.locator("ol.kv-trace__steps > li");
    await expect(steps).toHaveCount(TRACE.length);
    await expect(steps.nth(4)).toContainText(L["trace.step.NL_TO_SQL"]);
    await expect(steps.nth(4)).toContainText(fmt(L["trace.step_duration"], { seconds: "2.4" }));
    await expect(steps.nth(3)).toContainText(fmt(L["trace.detail_sources"], { count: 2 }));
    await expect(steps.nth(6)).toContainText(fmt(L["trace.detail_rows"], { count: 3 }));
    // sources
    await expect(dialog.locator(".kv-trace__source")).toHaveCount(2);
    await expect(dialog.locator("#src-1")).toContainText("AP Police Manual — Investigation");
    await expect(dialog.locator(".kv-trace__footer")).toHaveText(fmt(L["trace.total_time"], { seconds: "5.8" }));

    // Close ≥ 44 px, footer respects the safe-area inset
    const close = dialog.getByRole("button", { name: L["common.close"] });
    const cb = (await close.boundingBox())!;
    expect(cb.height).toBeGreaterThanOrEqual(44);
    expect(cb.width).toBeGreaterThanOrEqual(44);
    expect(await ruleText(page, ".kv-trace__footer")).toContain("safe-area-inset-bottom");
    expect(parseFloat(await dialog.locator(".kv-trace__footer").evaluate((el) => getComputedStyle(el).paddingBottom))).toBeGreaterThanOrEqual(16);
    await close.click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: L["query.view_trace"] }).last()).toBeFocused();
  });

  test("TC-UI-005-03 / AT-FR005-E03: a rejected answer's trace stops at the validation step", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await useLanguage(page, lang);
    await mockKavachApi(page, { persona: PERSONAS.analyst, signedIn: true });
    // the stub LLM wrote a DROP statement: 422 QUERY_REJECTED (NOT_SELECT); the log record holds the trace so far
    await page.route(QUERY_URL, (route) =>
      fulfillJson(route, 422, { error: "QUERY_REJECTED", reason: "NOT_SELECT", message: "Only read-only queries are allowed", statusCode: 422, requestId: "req-1", details: { queryId: QID } }),
    );
    await page.route(`**/kavach/api/v1/query/${QID}`, (route) =>
      fulfillJson(route, 200, answer({ route: "SQL", routeReason: "LLM: data question", outcome: "QUERY_REJECTED", answer: "", sql: null, rows: [], rowCount: null, rationale: null, citations: [], trace: TRACE.filter((s) => ["ROUTE", "DICTIONARY", "MASK", "NL_TO_SQL", "VALIDATE"].includes(s.step)), latencyMs: 2900 })),
    );
    await page.goto("/kavach/#/query");
    await page.getByLabel(L["query.input_label"]).fill("drop the FIR table");
    await page.getByRole("button", { name: L["query.ask"], exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: L["errors.query_rejected"] })).toBeVisible();
    await activate(page.getByRole("button", { name: L["query.view_trace"] }));
    const dialog = page.getByRole("dialog", { name: L["trace.title"] });
    await expect(dialog).toBeVisible();
    const steps = dialog.locator("ol.kv-trace__steps > li");
    await expect(steps.last()).toHaveText(fmt(L["trace.stopped"], { reason: L["query.reject_reason.NOT_SELECT"] }));
    await expect(steps.nth((await steps.count()) - 2)).toContainText(L["trace.step.VALIDATE"]);
    await expect(dialog.getByText(L["trace.step.EXECUTE"])).toHaveCount(0);
    await expect(dialog).toContainText("data question"); // model reason verbatim, without the "LLM:" prefix
    await expect(dialog).not.toContainText("LLM:");
    await expect(dialog).toContainText(L["trace.no_sources"]);
  });

  test("TC-UI-005-04: RETRIEVAL_UNAVAILABLE notice shows as an info alert above the answer", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await openWithAnswer(page, lang, answer({ notices: ["RETRIEVAL_UNAVAILABLE"], citations: [], answer: "Three FIRs were registered." }));
    const card = page.locator(".kv-q-card").last();
    const notice = card.getByRole("status").filter({ hasText: L["query.notice.RETRIEVAL_UNAVAILABLE"] });
    await expect(notice).toBeVisible();
    const before = await notice.evaluate((n) => {
      const a = document.querySelector(".kv-q-card__answer")!;
      return Boolean(n.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(before).toBe(true);
  });

  test("TC-UI-005-05: long excerpt — Read full excerpt fetches with a skeleton; failure shows the error + Retry; offline disables it", async ({ page, context }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await openWithAnswer(page, lang, answer({ citations: citations({ long: true }) }));
    let calls = 0;
    await page.route(`**/kavach/api/v1/documents/${DOC1}/excerpts/${CH1}`, async (route) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 700));
      if (calls === 1) await fulfillJson(route, 500, { error: "INTERNAL_ERROR", message: "x", statusCode: 500, requestId: "req-2" });
      else await fulfillJson(route, 200, { documentId: DOC1, chunkId: CH1, title: "AP Police Manual — Investigation", page: 12, content: `${LONG} The full text continues to the end of the section.` });
    });
    await activate(page.getByRole("button", { name: L["query.view_trace"] }).last());
    const dialog = page.getByRole("dialog", { name: L["trace.title"] });
    const source1 = dialog.locator(".kv-trace__source").first();
    const read = source1.getByRole("button", { name: L["trace.open_excerpt"] });

    // offline: the fetch is disabled with the offline text
    await context.setOffline(true);
    await expect(read).toBeDisabled();
    await expect(source1).toContainText(L["common.offline_action_disabled"]);
    await context.setOffline(false);
    await expect(read).toBeEnabled();

    await read.click();
    await expect(source1.locator(".kv-trace__skeleton")).toBeVisible();
    await expect(source1.getByRole("alert")).toContainText(L["trace.excerpt_error"]);
    await expect(source1.locator(".kv-trace__skeleton")).toBeHidden();
    await source1.getByRole("button", { name: L["common.retry"] }).click();
    await expect(source1).toContainText("The full text continues to the end of the section.");
    await expect(source1.getByRole("button", { name: L["trace.open_excerpt"] })).toHaveCount(0);
    expect(calls).toBe(2);
    // the second source's excerpt was not fetched
    await expect(dialog.locator(".kv-trace__source").nth(1).getByRole("button", { name: L["trace.open_excerpt"] })).toBeVisible();
  });

  test("TC-UI-005-06: Telugu — every drawer string in Telugu, no overflow at 320 px", async ({ page }) => {
    const L = LOCALES.te;
    await page.setViewportSize({ width: 320, height: 640 });
    await openWithAnswer(page, "te");
    await activate(page.getByRole("button", { name: L["query.view_trace"] }).last());
    const dialog = page.getByRole("dialog", { name: L["trace.title"] });
    await expect(dialog).toBeVisible();
    for (const key of ["trace.route", "trace.steps", "trace.sources"]) await expect(dialog.getByRole("heading", { name: L[key], exact: true })).toBeVisible();
    await expect(dialog).toContainText(L["trace.route_reason.USER_FORCED"]);
    for (const s of TRACE) await expect(dialog).toContainText(L[`trace.step.${s.step}`]);
    await expect(dialog).toContainText(fmt(L["trace.page"], { page: 12 }));
    await expect(dialog.locator(".kv-trace__footer")).toHaveText(fmt(L["trace.total_time"], { seconds: "5.8" }));
    await expect(dialog.getByRole("button", { name: L["common.close"] })).toBeVisible();
    await expect(dialog).not.toContainText("Sources and steps");
    await expect(dialog).not.toContainText("Write the query");
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
