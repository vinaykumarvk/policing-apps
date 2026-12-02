// TS-FR008-E2E-01 — SCR-013 posting editor + AP branding (docs/spec/ap-kavach/lld/FR-008-tests.md TC-UI-001..010, 012;
// AT-FR008-E01, AT-FR008-E02, AT-FR008-13/14 UI side). TC-UI-011 (KAVACH launcher) belongs to P09.
// Runs from the repo root config (playwright.config.ts) on 360x640 and 1280x800, in English and Telugu, against a
// vite preview of apps/platform-web with the platform API mocked in the browser (platform-posting-fixtures.ts).
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import en from "../../apps/platform-web/src/locales/en";
import te from "../../apps/platform-web/src/locales/te";
import { animationsSettled } from "./platform-fixtures";
import { addDays, mockPostingApi, todayIst } from "./platform-posting-fixtures";

const LOCALES = { en, te } as const;
type Lang = keyof typeof LOCALES;

function tr(lang: Lang, key: string, vars: Record<string, string | number> = {}): string {
  const raw = LOCALES[lang][key];
  if (raw === undefined) throw new Error(`missing locale key ${key}`);
  return raw.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? ""));
}

async function blockingViolations(page: Page): Promise<string[]> {
  await animationsSettled(page);
  const scan = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  return scan.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id} (${v.impact}) on ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

function isMobile(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) < 768;
}

async function openShell(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator(".users-table tbody tr").first()).toBeVisible();
}

async function openEditor(page: Page, lang: Lang, displayName: string): Promise<void> {
  await page.getByRole("button", { name: tr(lang, "posting.open_for", { name: displayName }) }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: tr(lang, "posting.title", { name: displayName }) })).toBeVisible();
  // form enabled once the posting list is loaded
  await expect(page.locator(".node-picker__input")).toBeEnabled();
}

async function pickNode(page: Page, lang: Lang, query: string, optionText: string): Promise<void> {
  const box = page.locator(".node-picker__input");
  await box.fill(query);
  const option = page.locator(".node-picker__option").filter({ hasText: optionText }).first();
  await expect(option).toBeVisible();
  await option.click();
  await expect(page.locator(".node-picker__selected")).toContainText(tr(lang, "posting.selected_unit", { name: "" }).trim());
}

for (const lang of ["en", "te"] as const) {
  const guntur = lang === "te" ? "గుంటూరు" : "Guntur";
  const palnadu = lang === "te" ? "పల్నాడు" : "Palnadu";

  test.describe(`posting editor (${lang})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((value) => {
        try {
          window.localStorage.setItem("platform_lang", value);
        } catch {
          /* storage unavailable */
        }
      }, lang);
    });

    test(`TC-UI-001 users table: Postings button ≥ 44 px per row; cards with data-label on phones (${lang})`, async ({ page }) => {
      await mockPostingApi(page);
      await openShell(page);
      const rows = page.locator(".users-table tbody tr");
      const count = await rows.count();
      expect(count).toBeGreaterThan(0);
      for (let i = 0; i < count; i++) {
        const button = rows.nth(i).getByRole("button", { name: tr(lang, "posting.open"), exact: false }).first();
        await expect(button).toBeVisible();
        await expect(button).toHaveText(tr(lang, "posting.open"));
        const box = await button.boundingBox();
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
      const cells = page.locator(".users-table tbody td");
      const n = await cells.count();
      for (let i = 0; i < n; i++) await expect(cells.nth(i)).toHaveAttribute("data-label", /.+/);
      if (isMobile(page)) await expect(page.locator(".users-table thead")).toBeHidden();
    });

    test(`TC-UI-002 / AT-FR008-E01 picker finds Guntur by Telugu name and by code (${lang})`, async ({ page }) => {
      await mockPostingApi(page);
      await openShell(page);
      await openEditor(page, lang, "New Officer");
      const box = page.locator(".node-picker__input");
      await box.fill("గుంటూరు");
      const first = page.locator(".node-picker__option").first();
      await expect(first).toContainText("గుంటూరు");
      await expect(first).toContainText("Guntur");
      await expect(first).toContainText(tr(lang, "posting.level.RANGE"));
      await expect(first).toContainText("ap.rng_guntur");
      await expect(page.locator(".node-picker__option").filter({ hasText: "ap.rng_guntur.dst_2814" }).first()).toContainText(
        tr(lang, "posting.level.DISTRICT"),
      );
      await expect(page.locator(".node-picker__status")).toHaveText(/\d+/);
      await expect(box).toHaveAttribute("aria-expanded", "true");

      await box.fill("2814");
      const byCode = page.locator(".node-picker__option");
      await expect(byCode.first()).toContainText("ap.rng_guntur.dst_2814");
      await expect(byCode.first()).toContainText(guntur);
      await expect(page.locator(".node-picker__status")).toHaveText(tr(lang, "posting.results_count", { count: await byCode.count() }));
    });

    test(`TC-UI-003 / AT-FR008-E02 a CIRCLE node offers only CI and Analyst (${lang})`, async ({ page }) => {
      await mockPostingApi(page);
      await openShell(page);
      await openEditor(page, lang, "New Officer");
      const role = page.getByLabel(tr(lang, "posting.role"), { exact: true });
      await expect(role).toBeDisabled();
      await pickNode(page, lang, "28140101", lang === "te" ? "గుంటూరు సర్కిల్ 1" : "Guntur Circle 1");
      await expect(role).toBeEnabled();
      const values = await role.locator("option").evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value).filter(Boolean));
      expect(values).toEqual(["ci", "analyst"]);
      await expect(role.locator("option", { hasText: tr(lang, "role.ci") })).toHaveCount(1);
    });

    test(`TC-UI-004 / AT-FR008-14 / AT-FR008-13 overlap shows the conflict; Mark as additional charge saves (${lang})`, async ({
      page,
    }) => {
      const state = await mockPostingApi(page);
      await openShell(page);
      await openEditor(page, lang, "SP Guntur");
      await pickNode(page, lang, "2815", palnadu);
      await page.getByLabel(tr(lang, "posting.role"), { exact: true }).selectOption("sp");
      await page.getByRole("button", { name: tr(lang, "posting.save") }).click();
      const conflict = page.locator(".posting-conflict");
      await expect(conflict).toBeVisible();
      await expect(conflict).toHaveAttribute("role", "alert");
      await expect(conflict).toContainText(guntur);
      expect(state.created).toHaveLength(0);

      await conflict.getByRole("button", { name: tr(lang, "posting.make_additional") }).click();
      await expect(page.getByRole("switch", { name: tr(lang, "posting.additional_charge") })).toBeChecked();
      await expect(conflict).toHaveCount(0);
      await page.getByRole("button", { name: tr(lang, "posting.save") }).click();
      await expect(page.locator(".posting-toast")).toContainText(tr(lang, "posting.saved"));
      expect(state.created).toHaveLength(1);
      expect(state.created[0]).toMatchObject({ nodeId: "2815", roleTemplate: "sp", isAdditionalCharge: true });
    });

    test(`TC-UI-005 / AC-UX-035 valid save: toast, card with status + dates, focus on the new card (${lang})`, async ({ page }) => {
      const state = await mockPostingApi(page);
      await openShell(page);
      await openEditor(page, lang, "New Officer");
      await expect(page.getByText(tr(lang, "posting.none"))).toBeVisible();
      await pickNode(page, lang, "2814", guntur);
      await page.getByLabel(tr(lang, "posting.role"), { exact: true }).selectOption("sp");
      await page.getByRole("button", { name: tr(lang, "posting.save") }).click();
      const toast = page.locator(".posting-toast");
      await expect(toast).toContainText(tr(lang, "posting.saved"));
      await expect(toast).toContainText(tr(lang, "posting.scope_delay"));
      await expect(toast).toHaveAttribute("role", "status");
      const card = page.locator(".posting-list--current .posting-card").first();
      await expect(card).toContainText(tr(lang, "posting.status.ACTIVE"));
      await expect(card).toContainText(tr(lang, "posting.open_ended"));
      await expect(card).toBeFocused();
      expect(state.created[0]).toMatchObject({ nodeId: "2814", roleTemplate: "sp", effectiveFrom: todayIst(), effectiveTo: null });
    });

    test(`TC-UI-006 End posting: default date yesterday, the card moves to History (${lang})`, async ({ page }) => {
      const state = await mockPostingApi(page);
      await openShell(page);
      await openEditor(page, lang, "SP Guntur");
      const current = page.locator(".posting-list--current .posting-card");
      await expect(current).toHaveCount(1);
      await current.getByRole("button", { name: tr(lang, "posting.end") }).click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("button", { name: tr(lang, "common.cancel") })).toBeFocused();
      await expect(dialog.getByLabel(tr(lang, "posting.end_date"))).toHaveValue(addDays(todayIst(), -1));
      await dialog.getByRole("button", { name: tr(lang, "posting.end") }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.locator(".posting-list--current .posting-card")).toHaveCount(0);
      expect(state.patched[0]).toEqual({ effectiveTo: addDays(todayIst(), -1) });
      await page.locator(".posting-history summary").click();
      await expect(page.locator(".posting-list--history .posting-card")).toHaveCount(2);
      await expect(page.locator(".posting-list--history .posting-card").first()).toContainText(tr(lang, "posting.status.ENDED"));
    });

    test(`TC-UI-007 phone layout: bottom sheet ≤ 90dvh, sticky Save bar, no horizontal scroll at 320 px (${lang})`, async ({
      page,
    }) => {
      test.skip(!isMobile(page), "phone layout");
      await mockPostingApi(page);
      await openShell(page);
      await openEditor(page, lang, "SP Guntur");
      const sheet = page.locator(".posting-sheet");
      const box = await sheet.boundingBox();
      const vh = page.viewportSize()!.height;
      expect(box!.height).toBeLessThanOrEqual(vh * 0.9 + 1);
      expect(Math.round(box!.y + box!.height)).toBe(vh); // anchored to the bottom
      const bar = page.locator(".posting-actionbar");
      const css = await bar.evaluate((el) => {
        const s = getComputedStyle(el);
        return { position: s.position, bottom: s.bottom, paddingBottom: parseFloat(s.paddingBottom) };
      });
      expect(css.position).toBe("sticky");
      expect(css.bottom).toBe("0px");
      expect(css.paddingBottom).toBeGreaterThanOrEqual(12);
      const save = page.getByRole("button", { name: tr(lang, "posting.save") });
      expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(48);
      await expect(save).toBeInViewport();

      await page.setViewportSize({ width: 320, height: 568 });
      const overflow = await page.evaluate(() => {
        const s = document.querySelector(".posting-sheet") as HTMLElement;
        return {
          doc: document.documentElement.scrollWidth - window.innerWidth,
          sheet: s.scrollWidth - s.clientWidth,
        };
      });
      expect(overflow.doc).toBeLessThanOrEqual(0);
      expect(overflow.sheet).toBeLessThanOrEqual(0);
    });

    test(`TC-UI-008 offline: Save and End disabled with the network banner (${lang})`, async ({ page, context }) => {
      await mockPostingApi(page);
      await openShell(page);
      await openEditor(page, lang, "SP Guntur");
      await context.setOffline(true);
      const banner = page.locator(".posting-banner--offline");
      await expect(banner).toBeVisible();
      await expect(banner).toHaveAttribute("role", "status");
      await expect(banner).toHaveText(tr(lang, "common.network_error"));
      await expect(page.getByRole("button", { name: tr(lang, "posting.save") })).toBeDisabled();
      await expect(page.locator(".posting-card__end")).toBeDisabled();
      await context.setOffline(false);
      await expect(banner).toHaveCount(0);
      await expect(page.getByRole("button", { name: tr(lang, "posting.save") })).toBeEnabled();
    });

    test(`TC-UI-009 keyboard order and Esc returns focus to the row button (${lang})`, async ({ page }) => {
      // The current posting is an additional charge here, so no overlap alert inserts its quick-fix button.
      await mockPostingApi(page, { existingIsAdditional: true });
      await openShell(page);
      const opener = page.getByRole("button", { name: tr(lang, "posting.open_for", { name: "SP Guntur" }) });
      await opener.focus();
      await page.keyboard.press("Enter");
      const title = page.getByRole("heading", { level: 2, name: tr(lang, "posting.title", { name: "SP Guntur" }) });
      await expect(title).toBeFocused();
      await expect(page.locator(".node-picker__input")).toBeEnabled();
      // Role is enabled once a unit is chosen; choose one, then walk the order from the title.
      await pickNode(page, lang, "2815", palnadu);
      await title.focus();
      const expected = [
        tr(lang, "common.close"),
        tr(lang, "posting.end"),
        "combobox",
        tr(lang, "posting.role"),
        tr(lang, "posting.from"),
        tr(lang, "posting.to"),
        tr(lang, "posting.additional_charge"),
        tr(lang, "posting.save"),
        tr(lang, "posting.history"),
      ];
      // A native date input has one tab stop per date part (day/month/year); consecutive stops on the same
      // control are collapsed so the order compares controls, not segments.
      const seen: string[] = [];
      for (let i = 0; i < 30 && seen.length < expected.length; i++) {
        await page.keyboard.press("Tab");
        const name = (
          await page.evaluate(() => {
            const el = document.activeElement as HTMLElement | null;
            if (!el) return "";
            if (el.getAttribute("role") === "combobox") return "combobox";
            if (el.tagName === "SUMMARY") return el.textContent ?? "";
            const labelled = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
            return labelled?.textContent ?? el.getAttribute("aria-label") ?? el.textContent ?? "";
          })
        ).trim();
        if (seen[seen.length - 1] !== name) seen.push(name);
      }
      expect(seen).toEqual(expected);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(opener).toBeFocused();
    });

    test(`TC-UI-010 AP branding on login and shell; no Kerala text, no lang=ml (${lang})`, async ({ page }) => {
      await mockPostingApi(page, { signedIn: false });
      await page.goto("/");
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await expect(page.getByText(tr(lang, "shell.org")).first()).toBeVisible();
      await expect(page.getByText(tr(lang, "login.authorised_only"))).toBeVisible();
      expect(await page.locator("body").innerText()).not.toMatch(/Kerala|കേരള|కేరళ/);
      expect(await page.content()).not.toMatch(/Kerala/);
      await expect(page.locator('[lang="ml"]')).toHaveCount(0);

      await page.unroute("**/api/v1/platform/**");
      await mockPostingApi(page, { signedIn: true });
      await openShell(page);
      await expect(page.locator(".app-bar").getByText(tr(lang, "shell.org"))).toBeVisible();
      expect(await page.content()).not.toMatch(/Kerala|కేరళ|കേരള/);
      await expect(page.locator('[lang="ml"]')).toHaveCount(0);
      await expect(page).toHaveTitle(tr(lang, "shell.title"));
    });

    test(`TC-UI-012 axe: 0 serious/critical in every editor state (${lang})`, async ({ page }) => {
      await mockPostingApi(page);
      await openShell(page);
      await openEditor(page, lang, "SP Guntur");
      expect(await blockingViolations(page)).toEqual([]);

      // results open
      await page.locator(".node-picker__input").fill("2815");
      await expect(page.locator(".node-picker__option").first()).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
      await page.locator(".node-picker__option").first().click();

      // validation / conflict state
      await page.getByLabel(tr(lang, "posting.role"), { exact: true }).selectOption("sp");
      await page.getByRole("button", { name: tr(lang, "posting.save") }).click();
      await expect(page.locator(".posting-conflict")).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);

      // history open + end dialog
      await page.locator(".posting-history summary").click();
      await page.locator(".posting-card__end").first().click();
      await expect(page.getByRole("alertdialog")).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
    });
  });
}
