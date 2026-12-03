// TS-FR013-E2E-01 — kavach-ui SCR-012 Model evaluation on mobile-en / mobile-te / desktop-en (TE-PLAYWRIGHT-KAVACH).
// The kavach-api is mocked IN THE BROWSER with contract-shaped bodies (API-KAV-EVAL-001..006: ModelVersion,
// EvaluationRun, Metric, ENV-API-CORE errors); the real harness, transitions and auth-matrix are covered by
// services/analytics (test_evaluate*.py) and apps/kavach-api (evaluation*.test.ts). Timers are faked (page.clock) so
// the 10-second poll and the 30-minute stuck warning are tested without waiting.
// Cases: lld/FR-013-tests.md TC-046..TC-050; acceptance AT-FR013-E01, AT-FR013-E02, AT-FR013-E03.
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import { LOCALES, PERSONAS, animationsSettled, mockKavachApi, projectLang, type Lang, type Persona } from "./kavach-fixtures";

const NOW = Date.parse("2026-12-03T10:00:00.000Z");
const MIN = 60_000;
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SHA = "3f9a1c0be2d47a5566778899aabbccddeeff00112233445566778899aabbccdd";

const DGP: Persona = { username: "p-dgp", displayName: "DGP", roles: ["ap_officer", "dgp"], scopePaths: ["ap"] };

interface Metric {
  metric: string;
  seriesKey: string;
  value: number;
  baselineValue: number | null;
  threshold: number | null;
  passed: boolean | null;
  label: "synthetic";
}
interface Run {
  evalRunId: string;
  modelVersionId: string;
  evalSetId: string;
  evalSetVersion: string;
  evalSetSha256: string;
  datasetProvenance: "synthetic";
  status: "RUNNING" | "COMPLETED" | "FAILED" | "ABORTED";
  passed: boolean | null;
  metrics: Metric[];
  fairness: Array<{ groupDimension: string; groupValue: string; metric: string; value: number; support: number }>;
  uatReportUri: string | null;
  triggeredBy: string;
  startedAt: string;
  finishedAt: string | null;
}
interface Version {
  modelVersionId: string;
  modelName: string;
  version: string;
  modelType: string;
  status: string;
  trainingDataSha256: string;
  latestRun: Run | null;
  createdAt: string;
}

const m = (metric: string, value: number, baselineValue: number | null, threshold: number | null, seriesKey = "ALL"): Metric => ({
  metric,
  seriesKey,
  value,
  baselineValue,
  threshold,
  passed: threshold === null ? null : metric === "MASE" ? value < threshold : value >= threshold,
  label: "synthetic",
});

function run(id: number, mv: string, status: Run["status"], metrics: Metric[], o: Partial<Run> = {}): Run {
  const passed = status === "COMPLETED" ? metrics.every((x) => x.passed !== false) : null;
  return {
    evalRunId: uuid(100 + id),
    modelVersionId: mv,
    evalSetId: uuid(900),
    evalSetVersion: "v1",
    evalSetSha256: SHA,
    datasetProvenance: "synthetic",
    status,
    passed,
    metrics,
    fairness: [],
    uatReportUri: status === "COMPLETED" ? `/api/v1/evaluation/runs/${uuid(100 + id)}/report` : null,
    triggeredBy: "ci",
    startedAt: iso(-3 * 60 * MIN),
    finishedAt: status === "RUNNING" ? null : iso(-2 * 60 * MIN),
    ...o,
  };
}

const FAIRNESS = [
  ...["PRECISION", "RECALL", "FPR", "SELECTION_RATE"].map((metric, i) => ({ groupDimension: "GENDER", groupValue: "F", metric, value: 0.7 + i / 100, support: 412 })),
  ...["PRECISION", "RECALL", "FPR", "SELECTION_RATE"].map((metric, i) => ({ groupDimension: "DISTRICT", groupValue: "2814", metric, value: 0.75 + i / 100, support: 1203 })),
];
const SERIES = [m("MASE", 1.04, 1.1, 1.0, "PRP|2814"), m("MASE", 0.61, 0.98, 1.0, "BOD|2815"), m("MASE", 0.7, 1.01, 1.0, "CAW|2816")];

/** ids: 1 kde APPROVED, 2 forecast APPROVED, 3 risk_lr v1 APPROVED (serving), 4 risk_lr v2 REJECTED, 5 risk_rf CANDIDATE, 6 anomaly CANDIDATE (optionally RUNNING) */
function versions(o: { anomalyRunningSinceMin?: number } = {}): Version[] {
  const v = (n: number, modelName: string, version: string, modelType: string, status: string, latestRun: Run | null): Version => ({
    modelVersionId: uuid(n),
    modelName,
    version,
    modelType,
    status,
    trainingDataSha256: SHA,
    latestRun,
    createdAt: iso(-n * 24 * 60 * MIN),
  });
  return [
    v(1, "hotspot_kde", "20261201.1", "CLUSTERING", "APPROVED", run(1, uuid(1), "COMPLETED", [m("PAI", 3.21, 1.4, null)])),
    v(2, "forecast_sarima", "20261201.1", "FORECAST", "APPROVED", run(2, uuid(2), "COMPLETED", [m("MASE", 0.72, 1.02, 1.0)])),
    v(3, "risk_lr", "20261201.1", "CLASSIFIER", "APPROVED", run(3, uuid(3), "COMPLETED", [m("PRECISION", 0.86, 0.61, 0.8), m("RECALL", 0.79, 0.55, 0.75)])),
    v(
      4,
      "risk_lr",
      "20261202.1",
      "CLASSIFIER",
      "REJECTED",
      run(4, uuid(4), "COMPLETED", [m("PRECISION", 0.83, 0.61, 0.8), m("RECALL", 0.71, 0.55, 0.75), m("AUC", 0.93, 0.68, null), m("FPR", 0.04, 0.0, null)]),
    ),
    v(5, "risk_rf", "20261203.1", "CLASSIFIER", "CANDIDATE", null),
    v(
      6,
      "anomaly_iforest",
      "20261203.1",
      "ANOMALY",
      "CANDIDATE",
      o.anomalyRunningSinceMin === undefined ? null : run(6, uuid(6), "RUNNING", [], { startedAt: iso(-o.anomalyRunningSinceMin * MIN), triggeredBy: "p-admin" }),
    ),
  ];
}

interface EvalMock {
  posts: Array<Record<string, unknown>>;
  cancels: string[];
  runGets: Record<string, number>;
  /** answer for the next POST /runs (default 202 RUNNING) */
  nextStart: Array<{ status: number; code?: string; details?: Record<string, unknown> }>;
  /** status the next GET /runs/{id} of a RUNNING run reports */
  finish: Record<string, Run["status"] | undefined>;
  items: Version[];
}

const json = (route: Route, status: number, body: unknown, headers: Record<string, string> = {}) =>
  route.fulfill({ status, contentType: "application/json", headers, body: JSON.stringify(body) });
const errorBody = (statusCode: number, error: string, details?: Record<string, unknown>) => ({ error, message: error, statusCode, ...(details ? { details } : {}) });

async function mockEvaluation(page: Page, items: Version[]): Promise<EvalMock> {
  const mock: EvalMock = { posts: [], cancels: [], runGets: {}, nextStart: [], finish: {}, items };
  const runById = (id: string) => mock.items.map((v) => v.latestRun).find((r) => r?.evalRunId === id) ?? null;
  await page.route(/\/kavach\/api\/v1\/evaluation\//, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/kavach\/api/, "");
    if (req.method() === "GET" && path === "/v1/evaluation/models") return json(route, 200, { items: mock.items });
    if (req.method() === "POST" && path === "/v1/evaluation/runs") {
      const body = JSON.parse(req.postData() ?? "{}") as Record<string, unknown>;
      mock.posts.push(body);
      const next = mock.nextStart.shift();
      if (next && next.status !== 202) return json(route, next.status, errorBody(next.status, next.code ?? "INTERNAL_ERROR", next.details), next.status === 503 ? { "retry-after": "30" } : {});
      const v = mock.items.find((x) => x.modelVersionId === body.modelVersionId);
      if (!v) return json(route, 404, errorBody(404, "NOT_FOUND"));
      const r = run(50 + mock.posts.length, v.modelVersionId, "RUNNING", [], { startedAt: new Date(await page.evaluate(() => Date.now())).toISOString(), triggeredBy: "p-admin" });
      v.latestRun = r;
      return json(route, 202, r);
    }
    const cancel = /^\/v1\/evaluation\/runs\/([0-9a-f-]{36})\/cancel$/.exec(path);
    if (cancel && req.method() === "POST") {
      mock.cancels.push(cancel[1]);
      const r = runById(cancel[1]);
      if (!r) return json(route, 404, errorBody(404, "NOT_FOUND"));
      if (r.status !== "RUNNING") return json(route, 409, errorBody(409, "CONFLICT"));
      r.status = "ABORTED";
      r.finishedAt = new Date(await page.evaluate(() => Date.now())).toISOString();
      return json(route, 200, r);
    }
    const get = /^\/v1\/evaluation\/runs\/([0-9a-f-]{36})$/.exec(path);
    if (get && req.method() === "GET") {
      mock.runGets[get[1]] = (mock.runGets[get[1]] ?? 0) + 1;
      const r = runById(get[1]);
      if (!r) return json(route, 404, errorBody(404, "NOT_FOUND"));
      const fin = mock.finish[get[1]];
      if (r.status === "RUNNING" && fin) {
        r.status = fin;
        r.finishedAt = new Date(await page.evaluate(() => Date.now())).toISOString();
        if (fin === "COMPLETED") {
          r.metrics = [m("PRECISION", 0.87, 0.61, 0.8), m("RECALL", 0.8, 0.55, 0.75), m("AUC", 0.97, 0.68, null), m("FPR", 0.03, 0.0, null)];
          r.passed = true;
          r.uatReportUri = `/api/v1/evaluation/runs/${r.evalRunId}/report`;
        }
      }
      const full = { ...r };
      if (r.modelVersionId === uuid(2)) full.metrics = [...r.metrics, ...SERIES];
      if (r.modelVersionId === uuid(4) || r.modelVersionId === uuid(3)) full.fairness = FAIRNESS;
      return json(route, 200, full);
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

async function open(page: Page, lang: Lang, persona: Persona, items: Version[] = versions(), hash = "#/evaluation"): Promise<EvalMock> {
  await page.clock.install({ time: NOW });
  await useLanguage(page, lang);
  await mockKavachApi(page, { persona, signedIn: true });
  const mock = await mockEvaluation(page, items);
  await page.goto(`/kavach/${hash}`);
  await expect(page.locator(".eval-page h1")).toBeVisible();
  return mock;
}

const fill = (s: string, vars: Record<string, string | number>) => Object.entries(vars).reduce((acc, [k, v]) => acc.replaceAll(`{{${k}}}`, String(v)), s);

function L(info: { project: { name: string } }) {
  const lang = projectLang(info.project.name);
  return { lang, T: LOCALES[lang] as Record<string, string>, mobile: info.project.name.startsWith("mobile") };
}

const row = (page: Page, n: number) => page.locator(`#eval-row-${uuid(n)}`);
const toggle = (page: Page, n: number) => row(page, n).locator(".eval-action--toggle");
const detail = (page: Page, n: number) => page.locator(`#eval-detail-${uuid(n)}`);

test.describe("SCR-012 model evaluation — every role views, synthetic label, baselines", () => {
  for (const [name, persona] of [
    ["analyst (P-AN-GNT)", PERSONAS.analyst],
    ["DGP (P-DGP)", DGP],
    ["SHO", PERSONAS.sho],
  ] as const) {
    test(`TC-046 / AT-FR013-E02: ${name} sees the banner, versions and synthetic metric rows but no Run button`, async ({ page }, info) => {
      const { lang, T, mobile } = L(info);
      await open(page, lang, persona);
      await expect(page.locator(".eval-page h1")).toHaveText(T["eval.title"]);
      const banner = page.getByRole("note");
      await expect(banner).toContainText(T["eval.synthetic_banner"]);
      await expect(page.locator(".eval-row")).toHaveCount(6);
      // Approved first (LLD §6.2-a order)
      await expect(page.locator(".eval-row").first().locator("[data-model-status]")).toHaveAttribute("data-model-status", "APPROVED");
      // table on desktop, cards (thead hidden) on phones
      await expect(page.locator(".eval-versions thead")).toBeVisible({ visible: !mobile });
      await expect(page.locator(".eval-action--run")).toHaveCount(0);
      await expect(page.locator(".eval-action--cancel")).toHaveCount(0);
      await expect(page.locator(".eval-admin-only")).toHaveText(T["eval.admin_only"]);
      await toggle(page, 4).click();
      await expect(toggle(page, 4)).toHaveAttribute("aria-expanded", "true");
      const rows = detail(page, 4).locator(".eval-metrics tbody tr");
      await expect(rows).toHaveCount(4);
      for (let i = 0; i < 4; i++) {
        await expect(rows.nth(i)).toContainText(T["eval.data_synthetic"]);
        await expect(rows.nth(i).locator(".eval-metric__baseline")).not.toHaveText("—"); // baseline beside every metric (AC-013-5)
      }
      // eval set version + short hash; fairness for a person-level model (BR-G7); report link to the run report
      await expect(detail(page, 4)).toContainText(fill(T["eval.eval_set"], { version: "v1", hash: SHA.slice(0, 8) }));
      await expect(detail(page, 4).locator(".eval-fairness tbody tr")).toHaveCount(2);
      await expect(detail(page, 4).locator(".eval-fairness tbody tr").first()).toContainText(T["eval.data_synthetic"]);
      const report = detail(page, 4).locator("a.eval-report");
      await expect(report).toHaveAttribute("href", `/kavach/api/v1/evaluation/runs/${uuid(104)}/report`);
      await expect(report).toHaveAttribute("target", "_blank");
      await expect(report).toHaveAttribute("rel", "noopener");
    });
  }

  test("TC-046: forecast lists the ALL row; 'Show all series' shows every series from GET run", async ({ page }, info) => {
    const { lang, T } = L(info);
    await open(page, lang, PERSONAS.analyst);
    await toggle(page, 2).click();
    await expect(detail(page, 2).locator(".eval-metrics").first().locator("tbody tr")).toHaveCount(1);
    const show = detail(page, 2).getByRole("button", { name: T["eval.show_all_series"] });
    await expect(show).toHaveAttribute("aria-expanded", "false");
    await show.click();
    await expect(show).toHaveAttribute("aria-expanded", "true");
    const series = detail(page, 2).locator(".eval-metrics").nth(1).locator("tbody tr");
    await expect(series).toHaveCount(3);
    await expect(series.first()).toHaveAttribute("data-series", "PRP|2814"); // sorted by value desc
    await expect(series.first()).toContainText(T["eval.fail"]);
    await expect(series.first()).toContainText(T["eval.data_synthetic"]);
  });
});

test.describe("SCR-012 admin run / poll / cancel", () => {
  test("TC-047 / AT-FR013-E01: Run → confirm (bottom sheet on phones) → RUNNING 'Running since' → polled every 10 s → finished announced; metrics beside baselines", async ({ page }, info) => {
    const { lang, T, mobile } = L(info);
    const mock = await open(page, lang, PERSONAS.admin);
    await expect(page.locator(".eval-admin-only")).toHaveCount(0);
    await row(page, 5).locator(".eval-action--run").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(fill(T["eval.run_confirm_title"], { model: "risk_rf", version: "20261203.1" }));
    await expect(dialog).toContainText(T["eval.run_confirm_body"]);
    await expect(dialog.getByRole("button", { name: T["common.cancel"] })).toBeFocused();
    await animationsSettled(page);
    const box = (await dialog.boundingBox())!;
    const vp = page.viewportSize()!;
    if (mobile) {
      expect(Math.round(box.y + box.height)).toBe(vp.height); // anchored to the bottom (bottom sheet)
      expect(Math.round(box.width)).toBe(vp.width);
    } else {
      expect(box.y + box.height).toBeLessThan(vp.height - 16); // centred dialog
    }
    await dialog.getByRole("button", { name: T["eval.run"] }).click();
    await expect(dialog).toHaveCount(0);
    expect(mock.posts).toEqual([{ modelVersionId: uuid(5) }]);
    await expect(row(page, 5).locator("[data-run-status]")).toHaveAttribute("data-run-status", "RUNNING");
    const since = T["eval.running_since"].replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace("{{time}}", ".+");
    await expect(row(page, 5)).toContainText(new RegExp(since));
    await expect(row(page, 5).locator(".eval-action--cancel")).toBeVisible();
    const runId = uuid(151);
    await page.clock.runFor(10_000);
    await expect.poll(() => mock.runGets[runId] ?? 0).toBe(1); // first poll after 10 s
    mock.finish[runId] = "COMPLETED";
    await page.clock.runFor(10_000);
    await expect.poll(() => mock.runGets[runId] ?? 0).toBeGreaterThanOrEqual(2);
    await expect(page.locator("[data-testid=eval-live]")).toHaveText(T["eval.finished_passed"]);
    await expect(page.locator("[data-testid=eval-live]")).toHaveAttribute("aria-live", "polite");
    await expect(row(page, 5).locator("[data-run-status]")).toHaveAttribute("data-run-status", "COMPLETED");
    await toggle(page, 5).click();
    const metrics = detail(page, 5).locator(".eval-metrics tbody tr");
    await expect(metrics).toHaveCount(4);
    await expect(metrics.first()).toContainText(T["eval.pass"]);
    await expect(detail(page, 5).locator("a.eval-report")).toBeVisible();
  });

  test("TC-047: Cancel on a RUNNING run → confirm → ABORTED, toast eval.finished_aborted; no Cancel on finished runs", async ({ page }, info) => {
    const { lang, T } = L(info);
    const mock = await open(page, lang, PERSONAS.admin, versions({ anomalyRunningSinceMin: 5 }));
    await expect(row(page, 1).locator(".eval-action--cancel")).toHaveCount(0);
    await row(page, 6).locator(".eval-action--cancel").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(T["eval.cancel_confirm_title"]);
    await expect(dialog).toContainText(T["eval.cancel_confirm_body"]);
    await dialog.getByRole("button", { name: T["eval.cancel"] }).click();
    expect(mock.cancels).toEqual([uuid(106)]);
    await expect(page.locator(".eval-toast")).toHaveText(T["eval.finished_aborted"]);
    await expect(row(page, 6).locator("[data-run-status]")).toHaveAttribute("data-run-status", "ABORTED");
    await expect(row(page, 6).locator("[data-run-status]")).toHaveText(T["eval.run_status.ABORTED"]);
    await expect(row(page, 6).locator(".eval-action--run")).toBeVisible();
  });

  test("TC-047: Cancel too late (409 CONFLICT) → toast eval.cancel_too_late", async ({ page }, info) => {
    const { lang, T } = L(info);
    const items = versions({ anomalyRunningSinceMin: 5 });
    const mock = await open(page, lang, PERSONAS.admin, items);
    items[5].latestRun!.status = "COMPLETED"; // the server finished it meanwhile
    items[5].latestRun!.passed = true;
    await row(page, 6).locator(".eval-action--cancel").click();
    await page.getByRole("dialog").getByRole("button", { name: T["eval.cancel"] }).click();
    expect(mock.cancels).toHaveLength(1);
    await expect(page.locator(".eval-toast")).toHaveText(T["eval.cancel_too_late"]);
  });

  test("TC-048: start → 409 EVALUATION_RUN_IN_PROGRESS → toast and focus moves to the running row", async ({ page }, info) => {
    const { lang, T } = L(info);
    const items = versions();
    const mock = await open(page, lang, PERSONAS.admin, items);
    mock.nextStart.push({ status: 409, code: "EVALUATION_RUN_IN_PROGRESS", details: { evalRunId: uuid(106) } });
    // CI started a run of the anomaly candidate meanwhile; the refreshed list shows it RUNNING
    items[5].latestRun = run(6, uuid(6), "RUNNING", [], { startedAt: iso(-2 * MIN) });
    await row(page, 6).locator(".eval-action--run").click();
    await page.getByRole("dialog").getByRole("button", { name: T["eval.run"] }).click();
    await expect(page.locator(".eval-toast")).toHaveText(T["errors.evaluation_run_in_progress"]);
    await expect(row(page, 6)).toBeFocused();
    await expect(row(page, 6).locator("[data-run-status]")).toHaveAttribute("data-run-status", "RUNNING");
  });

  test("TC-048: start → 503 ANALYTICS_UNAVAILABLE → Alert with Retry; Retry starts the run", async ({ page }, info) => {
    const { lang, T } = L(info);
    const mock = await open(page, lang, PERSONAS.admin);
    mock.nextStart.push({ status: 503, code: "ANALYTICS_UNAVAILABLE" });
    await row(page, 5).locator(".eval-action--run").click();
    await page.getByRole("dialog").getByRole("button", { name: T["eval.run"] }).click();
    const alert = page.locator(".eval-unavailable");
    await expect(alert).toHaveAttribute("role", "alert");
    await expect(alert).toContainText(T["errors.analytics_unavailable"]);
    await expect(row(page, 5).locator("[data-run-status]")).toHaveCount(0); // nothing started
    await alert.getByRole("button", { name: T["common.retry"] }).click();
    await expect(alert).toHaveCount(0);
    expect(mock.posts).toHaveLength(2);
    await expect(row(page, 5).locator("[data-run-status]")).toHaveAttribute("data-run-status", "RUNNING");
  });

  test("TC-048: start → 403 FORBIDDEN / 404 NOT_FOUND → toasts", async ({ page }, info) => {
    const { lang, T } = L(info);
    const mock = await open(page, lang, PERSONAS.admin);
    mock.nextStart.push({ status: 403, code: "FORBIDDEN" }, { status: 404, code: "NOT_FOUND" });
    await row(page, 5).locator(".eval-action--run").click();
    await page.getByRole("dialog").getByRole("button", { name: T["eval.run"] }).click();
    await expect(page.locator(".eval-toast")).toHaveText(T["errors.forbidden"]);
    await row(page, 5).locator(".eval-action--run").click();
    await page.getByRole("dialog").getByRole("button", { name: T["eval.run"] }).click();
    await expect(page.locator(".eval-toast")).toHaveText(T["errors.not_found"]);
  });

  test("TC-049: RUNNING for 31 minutes → eval.run_stuck warning", async ({ page }, info) => {
    const { lang, T } = L(info);
    await open(page, lang, PERSONAS.admin, versions({ anomalyRunningSinceMin: 31 }));
    await expect(row(page, 6).locator(".eval-stuck")).toHaveText(T["eval.run_stuck"]);
  });

  test("TC-049: RUNNING for 10 minutes shows no stuck warning until 30 minutes have passed", async ({ page }, info) => {
    const { lang, T } = L(info);
    await open(page, lang, PERSONAS.admin, versions({ anomalyRunningSinceMin: 10 }));
    await expect(row(page, 6)).toContainText(T["eval.run_status.RUNNING"]);
    await expect(row(page, 6).locator(".eval-stuck")).toHaveCount(0);
    await page.clock.runFor(21 * MIN);
    await expect(row(page, 6).locator(".eval-stuck")).toHaveText(T["eval.run_stuck"]);
  });

  test("offline: Run and Cancel are disabled (CLAUDE.md §15)", async ({ page, context }, info) => {
    const { lang, T } = L(info);
    await open(page, lang, PERSONAS.admin, versions({ anomalyRunningSinceMin: 5 }));
    await expect(row(page, 5).locator(".eval-action--run")).toBeEnabled();
    await context.setOffline(true);
    await expect(page.locator(".kv-offline")).toBeVisible();
    await expect(row(page, 5).locator(".eval-action--run")).toBeDisabled();
    await expect(row(page, 6).locator(".eval-action--cancel")).toBeDisabled();
    await expect(page.locator(".eval-page")).toContainText(T["common.offline_action_disabled"]);
    await context.setOffline(false);
  });
});

test.describe("AT-FR013-E03 rejected version", () => {
  test("Rejected tab: V2 REJECTED with its failing metric and the approved version still serving", async ({ page }, info) => {
    const { lang, T } = L(info);
    await open(page, lang, PERSONAS.analyst);
    const tabs = page.locator(".eval-tab");
    await expect(tabs.first()).toHaveAttribute("aria-pressed", "true");
    const rejected = page.getByRole("button", { name: new RegExp(`^${T["eval.status.REJECTED"]}`) });
    await rejected.click();
    await expect(rejected).toHaveAttribute("aria-pressed", "true");
    await expect(tabs.first()).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".eval-row")).toHaveCount(1);
    await expect(row(page, 4).locator("[data-model-status]")).toHaveText(T["eval.status.REJECTED"]);
    await expect(row(page, 4)).toContainText(T["evaluation.model_below_threshold"]);
    await expect(row(page, 4)).toContainText(fill(T["eval.serving_note"], { version: "20261201.1" }));
    await toggle(page, 4).click();
    const recall = detail(page, 4).locator('.eval-metrics tr[data-metric="RECALL"]');
    await expect(recall).toContainText(T["eval.fail"]);
    await expect(recall).toContainText(T["eval.data_synthetic"]);
    const auc = detail(page, 4).locator('.eval-metrics tr[data-metric="AUC"]');
    await expect(auc).toContainText(T["eval.no_threshold"]);
  });
});

test.describe("TC-050 accessibility and layout (SCR-012)", () => {
  async function blocking(page: Page): Promise<string[]> {
    await animationsSettled(page);
    const scan = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    return scan.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id} (${v.impact}) on ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
  }

  async function smallTargets(page: Page): Promise<string[]> {
    return page.evaluate(() => {
      const root = document.querySelector(".eval-page");
      if (!root) return ["no .eval-page"];
      const out: string[] = [];
      root.querySelectorAll("a, button, select, input").forEach((el) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return;
        if (r.height < 44 - 0.5) out.push(`${el.tagName.toLowerCase()}.${(el as HTMLElement).className} ${Math.round(r.height)}px`);
      });
      return out;
    });
  }

  test("axe 0 serious/critical (list, expanded metrics, dialog); targets ≥ 2.75rem; aria-expanded / aria-pressed; no horizontal overflow at 320 px", async ({ page }, info) => {
    const { lang, T } = L(info);
    await open(page, lang, PERSONAS.admin, versions({ anomalyRunningSinceMin: 5 }));
    expect(await blocking(page)).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);
    await expect(page.locator(".eval-tab")).toHaveCount(4);
    for (const tab of await page.locator(".eval-tab").all()) await expect(tab).toHaveAttribute("aria-pressed", /true|false/);
    await expect(toggle(page, 4)).toHaveAttribute("aria-expanded", "false");
    await toggle(page, 4).click();
    await toggle(page, 2).click();
    await detail(page, 2).getByRole("button", { name: T["eval.show_all_series"] }).click();
    await expect(detail(page, 4).locator(".eval-fairness")).toBeVisible();
    expect(await blocking(page)).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);
    await row(page, 5).locator(".eval-action--run").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(await blocking(page)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.setViewportSize({ width: 320, height: 700 });
    await page.clock.runFor(500);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, "horizontal overflow at 320 px").toBeLessThanOrEqual(0);
  });
});
