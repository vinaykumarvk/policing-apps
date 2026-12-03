// SCR-004 Image analysis (TS-FR006-E2E-01; lld/FR-006-tests.md TC-UI-006-01..09; AT-FR006-E01..E05; AC-UX-009..011) on
// mobile-en / mobile-te / desktop-en (TE-PLAYWRIGHT-KAVACH). The kavach-api is mocked in the browser with contract-shaped
// KavachClientConfig / ImageAnalysis / ApiError bodies (stub vision provider; no backend, no external call). Test
// images are drawn on a canvas in the page, so no binary fixture is committed.
import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { KAVACH_CONFIG, LOCALES, PERSONAS, mockKavachApi, projectLang, type Lang, type Persona } from "./kavach-fixtures";

const IMAGES_URL = "**/kavach/api/v1/images";
const SHA = "3f9a1c0be27d4a5f8c6b9e0d1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";

function fmt(s: string, vars: Record<string, string | number>): string {
  return s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ""));
}

function analysis(over: Record<string, unknown> = {}) {
  return {
    imageId: "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
    sha256: SHA,
    mimeType: "image/jpeg",
    sizeBytes: 48211,
    imagePolicy: "testing",
    provenanceNote: "test photo taken at training centre",
    question: "Is any weapon visible?",
    visionRoute: "VISION_ANALYSIS",
    visionModel: KAVACH_CONFIG.visionModel,
    externalApiNotice: true,
    result: {
      description: "Two people stand beside a parked motorcycle on a street.",
      answer: "A knife is visible in the right hand of one person.",
      objects: [
        { category: "PERSON", label: "adult male", confidence: 0.92 },
        { category: "PERSON", label: "adult female", confidence: 0.81 },
        { category: "WEAPON", label: "knife", confidence: 0.64 },
        { category: "VEHICLE", label: "motorcycle", confidence: 0.33 },
      ],
      text: ["STOP"],
      plates: ["AP07BX1234"],
    },
    imageUrl: null,
    createdAt: "2026-12-03T10:15:00.000Z",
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

const fulfillJson = (route: Route, status: number, body: unknown, headers: Record<string, string> = {}) =>
  route.fulfill({ status, contentType: "application/json", headers, body: JSON.stringify(body) });

async function open(page: Page, lang: Lang, o: { persona?: Persona; config?: Record<string, unknown> } = {}) {
  await useLanguage(page, lang);
  await mockKavachApi(page, { persona: o.persona ?? PERSONAS.analyst, signedIn: true });
  if (o.config) await page.route("**/kavach/api/v1/kavach/config", (route) => fulfillJson(route, 200, { ...KAVACH_CONFIG, ...o.config }));
  await page.goto("/kavach/#/images");
}

/** A real image drawn on a canvas in the page (JPEG/PNG bytes). */
async function makeImage(page: Page, width: number, height: number, mime: "image/jpeg" | "image/png" = "image/jpeg"): Promise<Buffer> {
  const b64 = await page.evaluate(
    ({ w, h, m }) => {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const g = c.getContext("2d")!;
      g.fillStyle = "#3a6ea5";
      g.fillRect(0, 0, w, h);
      g.fillStyle = "#ffd166";
      g.fillRect(w / 4, h / 4, w / 2, h / 2);
      return c.toDataURL(m).split(",")[1];
    },
    { w: width, h: height, m: mime },
  );
  return Buffer.from(b64, "base64");
}

const fileInput = (page: Page) => page.getByTestId("kv-img-file-input");

async function chooseImage(page: Page, name = "scene.jpg", width = 400, height = 300) {
  const buffer = await makeImage(page, width, height, name.endsWith(".png") ? "image/png" : "image/jpeg");
  await fileInput(page).setInputFiles({ name, mimeType: name.endsWith(".png") ? "image/png" : "image/jpeg", buffer });
}

function imagePosts(page: Page): Request[] {
  const posts: Request[] = [];
  page.on("request", (r) => {
    if (/\/kavach\/api\/v1\/images(\?|$)/.test(r.url()) && r.method() === "POST") posts.push(r);
  });
  return posts;
}

/** CSS rule text for a selector (proves a safe-area inset is part of the rule; env() resolves to 0 here). */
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

const noHorizontalOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.describe("SCR-004 Image analysis", () => {
  test("TC-UI-006-01 / AT-FR006-E01 / AC-UX-009: external-API notice first, names the model, role=note, no close control", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    await expect(page.getByRole("heading", { level: 1, name: L["nav.images"] })).toBeVisible();
    const notice = page.getByRole("note").filter({ hasText: L["image.notice_title"] });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(fmt(L["image.notice_body"], { model: KAVACH_CONFIG.visionModel }));
    await expect(notice.locator("button, a, [role=button]")).toHaveCount(0); // not dismissable
    await expect(page.locator(".kv-img-preview__img")).toHaveCount(0); // before any file is chosen
    const takePhoto = page.getByRole("button", { name: L["image.take_photo"] });
    const order = await notice.evaluate((n) => {
      const firstControl = document.querySelector(".kv-img-picker button, .kv-img-picker input")!;
      return Boolean(n.compareDocumentPosition(firstControl) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(order).toBe(true);
    await expect(takePhoto).toBeEnabled();
    await expect(page.getByText(L["image.empty_body"])).toBeVisible();
  });

  test("TC-UI-006-02 / AT-FR006-E02: phone — camera capture input behind a ≥ 44 px Take photo button; preview ≤ 70% of the viewport; sticky 48 px Analyse", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await page.setViewportSize({ width: 360, height: 640 });
    await open(page, lang);
    const camera = page.locator('input[accept="image/jpeg,image/png,image/webp"][capture]');
    await expect(camera).toHaveCount(1);
    await expect(camera).toHaveAttribute("capture", "environment");
    const takePhoto = page.getByRole("button", { name: L["image.take_photo"] });
    expect((await takePhoto.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // the Take photo button opens the capture input
    const chooser = page.waitForEvent("filechooser");
    await takePhoto.click();
    const fc = await chooser;
    expect(await fc.element().evaluate((el) => el.hasAttribute("capture"))).toBe(true);
    await fc.setFiles({ name: "tall.jpg", mimeType: "image/jpeg", buffer: await makeImage(page, 300, 1500) });

    const img = page.locator(".kv-img-preview__img");
    await expect(img).toBeVisible();
    await expect(img).toHaveAttribute("alt", fmt(L["image.preview_alt"], { name: "tall.jpg" }));
    await expect.poll(async () => (await img.boundingBox())?.height ?? 0).toBeGreaterThan(0);
    const ib = (await img.boundingBox())!;
    expect(ib.height).toBeLessThanOrEqual(0.7 * 640 + 1);
    const container = (await page.locator(".kv-img-preview").boundingBox())!;
    expect(ib.width).toBeLessThanOrEqual(container.width + 0.5);

    const analyse = page.getByRole("button", { name: L["image.analyse"], exact: true });
    await expect(analyse).toBeEnabled();
    const bar = page.locator(".kv-img-actions");
    expect(await bar.evaluate((el) => getComputedStyle(el).position)).toBe("sticky");
    const ab = (await analyse.boundingBox())!;
    expect(Math.round(ab.height)).toBe(48);
    const barInner = await bar.evaluate((el) => {
      const s = getComputedStyle(el);
      return el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    });
    expect(Math.abs(ab.width - barInner)).toBeLessThanOrEqual(1); // full width
    expect(await ruleText(page, ".kv-img-actions")).toContain("safe-area-inset-bottom");
    expect(parseFloat(await bar.evaluate((el) => getComputedStyle(el).paddingBottom))).toBeGreaterThanOrEqual(16);
    expect(await noHorizontalOverflow(page)).toBe(true);
  });

  test("TC-UI-006-03 / AT-FR006-E03 / AC-UX-010: an 11 MB file is refused under the control with no request", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    const posts = imagePosts(page);
    await page.route(IMAGES_URL, (route) => fulfillJson(route, 201, analysis()));
    await expect(page.getByRole("button", { name: L["image.choose_file"] })).toBeEnabled();
    await fileInput(page).setInputFiles({ name: "big.jpg", mimeType: "image/jpeg", buffer: Buffer.alloc(11 * 1024 * 1024, 0xff) });
    const error = page.locator(".kv-img-picker__error");
    await expect(error).toHaveText(L["image.reason.TOO_LARGE"]);
    await expect(error).toHaveAttribute("role", "alert");
    // under the upload control
    const eb = (await error.boundingBox())!;
    const cb = (await page.getByRole("button", { name: L["image.choose_file"] }).boundingBox())!;
    expect(eb.y).toBeGreaterThanOrEqual(cb.y + cb.height - 1);
    await expect(page.locator(".kv-img-preview__img")).toHaveCount(0);
    await expect(page.getByRole("button", { name: L["image.analyse"], exact: true })).toBeDisabled();
    // other client checks: empty file and wrong type
    await fileInput(page).setInputFiles({ name: "empty.png", mimeType: "image/png", buffer: Buffer.alloc(0) });
    await expect(error).toHaveText(L["image.reason.EMPTY_FILE"]);
    await fileInput(page).setInputFiles({ name: "notes.gif", mimeType: "image/gif", buffer: Buffer.from("GIF89a") });
    await expect(error).toHaveText(L["image.reason.UNSUPPORTED_TYPE"]);
    await page.waitForTimeout(300);
    expect(posts).toHaveLength(0);
  });

  test("TC-UI-006-04 / AT-FR006-E03: server content mismatch — alert with the reason and 'Nothing was stored'", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    const posts = imagePosts(page);
    await page.route(IMAGES_URL, (route) =>
      fulfillJson(route, 422, { error: "IMAGE_REJECTED", reason: "CONTENT_MISMATCH", message: "File content is not the declared image type", statusCode: 422, requestId: "req-9" }),
    );
    // a PDF renamed to .jpg passes the client check (name + declared type) — only the server sees the bytes
    await fileInput(page).setInputFiles({ name: "scan.jpg", mimeType: "image/jpeg", buffer: Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n") });
    await page.getByRole("button", { name: L["image.analyse"], exact: true }).click();
    const alert = page.getByRole("alert").filter({ hasText: L["errors.image_rejected"] });
    await expect(alert).toBeVisible();
    await expect(alert).toContainText(L["image.reason.CONTENT_MISMATCH"]);
    await expect(alert).toContainText(L["image.nothing_stored"]);
    expect(posts).toHaveLength(1);
    await expect(page.locator(".kv-img-preview__img")).toHaveCount(0); // the bad file is cleared
    await expect(page.getByRole("button", { name: L["image.choose_file"] })).toBeFocused();
  });

  test("TC-UI-006-05 / AT-FR006-E04 / AC-UX-011: results — description, answer, grouped objects with confidence words + %, text, mono plates, SHA-256 prefix, model; focus on Results", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    const posts = imagePosts(page);
    await page.route(IMAGES_URL, async (route) => {
      await new Promise((r) => setTimeout(r, 600));
      await fulfillJson(route, 201, analysis());
    });
    await chooseImage(page);
    await page.getByLabel(L["image.question_label"]).fill("Is any weapon visible?");
    await page.getByLabel(L["image.provenance_label"]).fill("test photo taken at training centre");
    await page.getByRole("button", { name: L["image.analyse"], exact: true }).click();
    // upload progress (role=progressbar with a value) or the analysing step is shown while the request is open
    await expect(page.getByRole("progressbar").or(page.locator(".kv-img-progress__label").getByText(L["image.analysing"]))).toBeVisible();
    const bar = page.getByRole("progressbar");
    if (await bar.count()) expect(Number(await bar.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(0);

    const heading = page.getByRole("heading", { name: L["image.results"] });
    await expect(heading).toBeFocused();
    const results = page.locator(".kv-img-results");
    await expect(results.getByRole("heading", { name: L["image.description"] })).toBeVisible();
    await expect(results).toContainText("Two people stand beside a parked motorcycle on a street.");
    await expect(results.getByRole("heading", { name: L["image.answer"] })).toBeVisible();
    await expect(results).toContainText("A knife is visible in the right hand of one person.");
    for (const cat of ["PERSON", "WEAPON", "VEHICLE"]) await expect(results.getByRole("heading", { name: L[`image.category.${cat}`] })).toBeVisible();
    await expect(results.getByRole("heading", { name: L["image.category.DRUG_PACKET"] })).toHaveCount(0);
    await expect(results).toContainText(fmt(L["image.confidence"], { level: L["image.level.high"], percent: 92 }));
    await expect(results).toContainText(fmt(L["image.confidence"], { level: L["image.level.medium"], percent: 64 }));
    await expect(results).toContainText(fmt(L["image.confidence"], { level: L["image.level.low"], percent: 33 }));
    await expect(results.getByRole("heading", { name: L["image.text_found"] })).toBeVisible();
    await expect(results).toContainText("STOP");
    const plate = results.locator(".kv-img-plate");
    await expect(plate).toHaveText("AP07BX1234");
    expect(await plate.evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/Mono|monospace|Menlo/i);
    expect(await plate.evaluate((el) => getComputedStyle(el).wordBreak)).toBe("break-all");
    await expect(results.locator(".kv-img-record__hash")).toHaveText(SHA.slice(0, 12));
    await expect(results).toContainText(L["image.sha256"]);
    await expect(results).toContainText(KAVACH_CONFIG.visionModel);
    await expect(results).toContainText(L["image.ai_caution"]);
    expect(await noHorizontalOverflow(page)).toBe(true);

    // multipart body: file, question, language, provenance note
    expect(posts).toHaveLength(1);
    const body = posts[0].postDataBuffer()!.toString("latin1");
    for (const field of ['name="file"', 'name="question"', 'name="language"', 'name="provenanceNote"']) expect(body).toContain(field);
    // nothing about the analysis is written to browser storage
    const stored = await page.evaluate(() => JSON.stringify({ ...window.localStorage }) + JSON.stringify({ ...window.sessionStorage }));
    expect(stored).not.toContain(SHA);

    // "Analyse another image" resets
    await page.getByRole("button", { name: L["image.new"] }).click();
    await expect(heading).toHaveCount(0);
    await expect(page.locator(".kv-img-preview__img")).toHaveCount(0);
    await expect(page.getByLabel(L["image.question_label"])).toHaveValue("");
  });

  test("TC-UI-006-06 / AT-FR006-E05: vision failure keeps image, question and note; Try again → results", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    let n = 0;
    await page.route(IMAGES_URL, async (route) => {
      n += 1;
      if (n === 1) await fulfillJson(route, 503, { error: "LLM_UNAVAILABLE", message: "The AI service did not respond.", statusCode: 503 }, { "Retry-After": "5" });
      else await fulfillJson(route, 201, analysis());
    });
    await chooseImage(page);
    await page.getByLabel(L["image.question_label"]).fill("Is any weapon visible?");
    await page.getByLabel(L["image.provenance_label"]).fill("test photo taken at training centre");
    await page.getByRole("button", { name: L["image.analyse"], exact: true }).click();
    const alert = page.getByRole("alert").filter({ hasText: L["errors.llm_unavailable"] });
    await expect(alert).toBeVisible();
    await expect(page.locator(".kv-img-preview__img")).toBeVisible();
    await expect(page.getByLabel(L["image.question_label"])).toHaveValue("Is any weapon visible?");
    await expect(page.getByLabel(L["image.provenance_label"])).toHaveValue("test photo taken at training centre");
    await alert.getByRole("button", { name: L["image.try_again"] }).click();
    await expect(page.getByRole("heading", { name: L["image.results"] })).toBeFocused();
    await expect(alert).toHaveCount(0);
    expect(n).toBe(2);
  });

  test("TC-UI-006-07: restricted policy — restricted notice; Take photo, Choose file and Analyse disabled", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang, { config: { imagePolicy: "restricted", uploadsAllowed: false } });
    const notice = page.getByRole("note").filter({ hasText: L["image.restricted_disabled"] });
    await expect(notice).toBeVisible();
    await expect(page.getByText(L["image.notice_title"])).toHaveCount(0);
    await expect(page.getByRole("button", { name: L["image.take_photo"] })).toBeDisabled();
    await expect(page.getByRole("button", { name: L["image.choose_file"] })).toBeDisabled();
    await expect(page.getByRole("button", { name: L["image.analyse"], exact: true })).toBeDisabled();
    await expect(page.locator('input[type="file"]:not([disabled])')).toHaveCount(0);
  });

  test("TC-UI-006-08: offline — upload and Analyse disabled with the offline text; previous results stay readable", async ({ page, context }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang);
    await page.route(IMAGES_URL, (route) => fulfillJson(route, 201, analysis()));
    await chooseImage(page);
    await page.getByRole("button", { name: L["image.analyse"], exact: true }).click();
    await expect(page.getByRole("heading", { name: L["image.results"] })).toBeVisible();

    await context.setOffline(true);
    await expect(page.getByRole("button", { name: L["image.take_photo"] })).toBeDisabled();
    await expect(page.getByRole("button", { name: L["image.choose_file"] })).toBeDisabled();
    await expect(page.getByRole("button", { name: L["image.analyse"], exact: true })).toBeDisabled();
    await expect(page.locator(".kv-img-actions")).toContainText(L["common.offline_action_disabled"]);
    await expect(page.getByRole("heading", { name: L["image.results"] })).toBeVisible();
    await expect(page.locator(".kv-img-results")).toContainText("Two people stand beside a parked motorcycle on a street.");
    await context.setOffline(false);
    await expect(page.getByRole("button", { name: L["image.choose_file"] })).toBeEnabled();
  });

  test("TC-UI-006-09: Telugu at 320 px — labels in Telugu, no horizontal scroll", async ({ page }) => {
    const L = LOCALES.te;
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, "te");
    await page.route(IMAGES_URL, (route) => fulfillJson(route, 201, analysis({ result: { ...analysis().result } })));
    await expect(page.getByRole("note")).toContainText(L["image.notice_title"]);
    for (const key of ["image.take_photo", "image.choose_file", "image.analyse"]) await expect(page.getByRole("button", { name: L[key] })).toBeVisible();
    await expect(page.getByLabel(L["image.question_label"])).toBeVisible();
    await expect(page.getByLabel(L["image.provenance_label"])).toBeVisible();
    await expect(page.getByText(L["image.provenance_hint_testing"])).toBeVisible();
    expect(await noHorizontalOverflow(page)).toBe(true);
    await chooseImage(page, "a-very-long-file-name-from-the-camera-roll-IMG_20261203_101500123.jpg", 1200, 900);
    await page.getByRole("button", { name: L["image.analyse"], exact: true }).click();
    await expect(page.getByRole("heading", { name: L["image.results"] })).toBeFocused();
    for (const key of ["image.description", "image.objects", "image.text_found", "image.plates", "image.record"]) {
      await expect(page.getByRole("heading", { name: L[key] })).toBeVisible();
    }
    await expect(page.locator(".kv-img")).not.toContainText("Analyse image");
    expect(await noHorizontalOverflow(page)).toBe(true);
  });

  test("SCR-004 permission: platform administrator sees no nav item and a permission notice on #/images", async ({ page }, info) => {
    const lang = projectLang(info.project.name);
    const L = LOCALES[lang];
    await open(page, lang, { persona: PERSONAS.admin });
    await expect(page.getByRole("heading", { level: 1, name: L["common.no_access_title"] })).toBeVisible();
    await expect(page.getByRole("link", { name: L["nav.images"] })).toHaveCount(0);
    await expect(page.getByRole("button", { name: L["image.take_photo"] })).toHaveCount(0);
  });
});
