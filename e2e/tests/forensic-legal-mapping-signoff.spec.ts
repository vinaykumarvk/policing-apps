// FR-012-legacy §5 UI changes — Forensic CaseDetail approve / reject of an AI-suggested legal mapping through the
// sign-off decision sheet (TS-FR012-E2E-01 forensic part; AT-FR012-E06; ux SCR-015 / CMP-029; AC-012-2, AC-012-6).
//   - Review only on the AI-suggested pending row (not on the officer-entered one)
//   - decision radio (nothing preselected) + required basis (VAL-013: empty / < 20 chars / one-word basis blocked)
//   - Approve → POST /api/v1/legal/mappings/:id/approve {decision: CONCUR, basis} (never rank / node / time);
//     Reject → POST .../reject {decision: REJECT, basis}; row becomes Confirmed / Rejected, toast, focus back on the row
//   - < 48rem: bottom sheet (full width, anchored to the bottom) with a sticky, safe-area-padded action bar;
//     ≥ 48rem: centred dialog ≤ 36rem
//   - offline disables submission and shows the offline notice; API refusal codes shown (AI_SIGNOFF_SELF)
//   - en and te (secondary-language labels via <Bilingual>)
//
// Self-contained (same pattern as stepup-publish.spec.ts): forensic-ui is built once into a temporary directory and
// served from a synthetic origin; every API response is synthetic. No backend, database or secret.
import { expect, test, type Page, type Route } from "@playwright/test";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "../..");
const FORENSIC = "http://forensic.test";
const CASE_ID = "3a4b5c6d-7e8f-4a1b-9c2d-3e4f5a6b7c8d";
const AI_MAPPING = "11111111-2222-4333-8444-555555555555";
const MANUAL_MAPPING = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const BASIS = "Verified the seizure memo and the statute text against the case diary";

const EN = {
  statutes: "Applicable Statutes",
  review: "Review",
  dialog: /Review legal section/,
  concur: "Concur",
  reject: "Reject",
  basis: "Your independent basis",
  approveSign: "Approve and sign",
  rejectSign: "Reject and sign",
  choose: "Choose a decision.",
  confirmed: "Confirmed",
  rejected: "Rejected",
  recorded: "Sign-off recorded",
  offline: "You are offline. A decision can be recorded only when you are back online.",
  self: "You requested this item, so another officer must decide it.",
  tooShort: "Write at least 20 characters.",
};
const TE = { basis: "మీ స్వతంత్ర ఆధారం", decision: "మీ నిర్ణయం", statutes: "వర్తించే చట్టాలు" };

let buildRoot = "";
let forensicDist = "";

test.beforeAll(async () => {
  test.setTimeout(300_000);
  buildRoot = mkdtempSync(join(tmpdir(), "p12-forensic-signoff-e2e-"));
  forensicDist = join(buildRoot, "forensic-ui");
  execSync(`npm --prefix apps/forensic-ui run build -- --outDir "${forensicDist}" --emptyOutDir`, {
    cwd: REPO_ROOT,
    env: { ...process.env, VITE_API_BASE_URL: FORENSIC },
    stdio: "pipe",
  });
});

test.afterAll(() => {
  if (buildRoot) rmSync(buildRoot, { recursive: true, force: true });
});

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

function serveStatic(route: Route, dist: string, pathname: string) {
  const candidate = join(dist, decodeURIComponent(pathname));
  const file = candidate.startsWith(dist) && existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(dist, "index.html");
  return route.fulfill({
    status: 200,
    headers: { "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream" },
    body: readFileSync(file),
  });
}

interface World {
  bodies: Array<{ path: string; body: Record<string, unknown> }>;
  aiStatus: "SUGGESTED" | "CONFIRMED" | "REJECTED";
  refuseWith: string | null;
}

const officer = {
  user_id: "8b0a3c2e-1f4d-4e6a-9c7b-2d5e6f708192",
  username: "sp.guntur",
  full_name: "District SP",
  user_type: "OFFICER",
  email: "sp@example.test",
  phone: "",
  is_active: true,
  roles: ["SUPERVISOR"],
};

function mappings(w: World) {
  return [
    {
      mappingId: AI_MAPPING,
      statuteId: "st-1",
      section: "NDPS 20(b)",
      act_name: "NDPS Act",
      mappingSource: "AUTO",
      status: w.aiStatus,
      confirmed: w.aiStatus === "CONFIRMED",
      aiOutputId: "0b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a4b",
      aiOutputStatus: w.aiStatus === "SUGGESTED" ? "PENDING_REVIEW" : w.aiStatus === "CONFIRMED" ? "SIGNED_CONCUR" : "REJECTED",
    },
    {
      mappingId: MANUAL_MAPPING,
      statuteId: "st-2",
      section: "IPC 420",
      act_name: "Indian Penal Code",
      mappingSource: "MANUAL",
      status: "CONFIRMED",
      confirmed: true,
      aiOutputId: null,
      aiOutputStatus: null,
    },
  ];
}

async function mockWorld(page: Page, opts: { secondaryLang?: "te" } = {}): Promise<World> {
  const w: World = { bodies: [], aiStatus: "SUGGESTED", refuseWith: null };
  await page.route("**/*", (route) => route.abort());
  await page.route(`${FORENSIC}/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (!path.startsWith("/api/")) return serveStatic(route, forensicDist, path === "/" ? "/index.html" : path);
    const method = route.request().method();
    if (path === "/api/v1/auth/config") return route.fulfill({ json: { directLogin: false, platformLoginUrl: "http://platform.test/" } });
    if (path === "/api/v1/auth/me") return route.fulfill({ json: { user: officer } });
    if (path === "/api/v1/auth/platform-sso") return route.fulfill({ json: { user: officer } });
    if (path === `/api/v1/cases/${CASE_ID}`) {
      return route.fulfill({
        json: { case: { case_id: CASE_ID, case_number: "FC-2026-0042", title: "Handset seizure analysis", case_type: "MOBILE_DEVICE", state_id: "IN_ANALYSIS", priority: "HIGH", assigned_to: null, description: "Synthetic case", created_at: "2026-12-01T10:00:00Z" } },
      });
    }
    if (path === `/api/v1/legal/mappings/case/${CASE_ID}`) return route.fulfill({ json: { mappings: mappings(w) } });
    const m = /^\/api\/v1\/legal\/mappings\/([0-9a-f-]+)\/(approve|reject)$/.exec(path);
    if (m && method === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      w.bodies.push({ path, body });
      if (w.refuseWith) {
        return route.fulfill({ status: 403, json: { error: w.refuseWith, message: "refused", statusCode: 403 } });
      }
      w.aiStatus = m[2] === "approve" ? "CONFIRMED" : "REJECTED";
      return route.fulfill({
        json: {
          outputId: "0b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a4b",
          outputStatus: m[2] === "approve" ? "SIGNED_CONCUR" : "REJECTED",
          signoff: { decision: body.decision, basis: body.basis, signerUserId: "sp.guntur", signedAt: "2026-12-03T10:00:00.000000Z" },
          legacyState: { state_id: w.aiStatus },
        },
      });
    }
    if (/\/(evidence|findings|reports)$/.test(path)) return route.fulfill({ json: { evidence: [], findings: [], reports: [] } });
    if (path.endsWith("/transitions")) return route.fulfill({ json: { transitions: [] } });
    if (path.endsWith("/notes")) return route.fulfill({ json: { notes: [] } });
    if (path.endsWith("/activity")) return route.fulfill({ json: { events: [] } });
    return route.fulfill({ status: 404, json: { error: "NOT_FOUND", message: "x", statusCode: 404 } });
  });
  if (opts.secondaryLang) {
    await page.addInitScript((lang) => {
      try {
        localStorage.setItem("forensic_secondary_lang", lang);
      } catch {
        /* storage blocked */
      }
    }, opts.secondaryLang);
  }
  return w;
}

async function openCase(page: Page) {
  await page.goto(`${FORENSIC}/#sso=launch-synthetic`);
  await expect(page.locator(".app-shell, main, #root > *").first()).toBeVisible();
  await page.goto(`${FORENSIC}/#/cases/${CASE_ID}`);
  await expect(page.getByRole("heading", { level: 1, name: "Handset seizure analysis" })).toBeVisible();
}

const aiRow = (page: Page) => page.locator(`#mapping-row-${AI_MAPPING}`);
const manualRow = (page: Page) => page.locator(`#mapping-row-${MANUAL_MAPPING}`);

for (const viewport of [
  { width: 360, height: 640, label: "360x640", mobile: true },
  { width: 1280, height: 800, label: "1280x800", mobile: false },
]) {
  test.describe(`forensic legal-mapping sign-off ${viewport.label}`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test(`AT-FR012-E06 approve an AI mapping with a basis (${viewport.label})`, async ({ page }) => {
      const w = await mockWorld(page);
      await openCase(page);

      // Review only on the AI-suggested pending row.
      await expect(aiRow(page).getByRole("button", { name: EN.review })).toBeVisible();
      await expect(manualRow(page).getByRole("button", { name: EN.review })).toHaveCount(0);

      await aiRow(page).getByRole("button", { name: EN.review }).click();
      const dialog = page.getByRole("dialog", { name: EN.dialog });
      await expect(dialog).toBeVisible();

      // Nothing preselected; submit disabled until a decision and a valid basis exist.
      const radios = dialog.getByRole("radio");
      await expect(radios).toHaveCount(3); // Concur / Concur with changes / Reject (MODIFY allowed for legal mappings)
      for (let i = 0; i < 3; i++) await expect(radios.nth(i)).not.toBeChecked();
      const submit = dialog.getByRole("button", { name: EN.choose });
      await expect(submit).toBeDisabled();

      await dialog.getByRole("radio", { name: /^Concur The AI/ }).check();
      const basis = dialog.getByLabel(EN.basis);
      await expect(basis).toBeVisible();
      expect(await basis.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
      await basis.fill("too short");
      await basis.blur();
      await expect(dialog.getByText(EN.tooShort)).toBeVisible();
      await expect(dialog.getByRole("button", { name: EN.approveSign })).toBeDisabled();

      // Layout: bottom sheet < 48rem with a sticky, safe-area-padded action bar; centred dialog ≥ 48rem.
      const box = (await dialog.boundingBox())!;
      if (viewport.mobile) {
        expect(Math.round(box.y + box.height)).toBeGreaterThanOrEqual(viewport.height - 1);
        expect(Math.round(box.width)).toBe(viewport.width);
        const bar = dialog.locator(".ui-modal__actions");
        expect(await bar.evaluate((el) => getComputedStyle(el).position)).toBe("sticky");
        expect(await bar.evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom))).toBeGreaterThanOrEqual(16);
        const btn = dialog.getByRole("button", { name: EN.approveSign });
        expect((await btn.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      } else {
        expect(box.width).toBeLessThanOrEqual(576 + 1);
        expect(box.y).toBeGreaterThan(0);
        expect(Math.round(box.y + box.height)).toBeLessThan(viewport.height);
      }
      // No horizontal overflow.
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      await basis.fill(BASIS);
      await dialog.getByRole("button", { name: EN.approveSign }).click();
      await expect(dialog).toBeHidden();

      expect(w.bodies).toEqual([{ path: `/api/v1/legal/mappings/${AI_MAPPING}/approve`, body: { decision: "CONCUR", basis: BASIS } }]);
      await expect(page.getByText(EN.recorded).first()).toBeVisible();
      await expect(aiRow(page).getByText(EN.confirmed, { exact: true })).toBeVisible();
      await expect(aiRow(page).getByRole("button", { name: EN.review })).toHaveCount(0);
      await expect(aiRow(page)).toBeFocused();
    });

    test(`reject with its own basis; refusal codes shown; offline blocks submission (${viewport.label})`, async ({ page, context }) => {
      const w = await mockWorld(page);
      await openCase(page);

      // API refusal (requester cannot sign) is shown in the sheet, the mapping stays pending, the form is kept.
      w.refuseWith = "AI_SIGNOFF_SELF";
      await aiRow(page).getByRole("button", { name: EN.review }).click();
      let dialog = page.getByRole("dialog", { name: EN.dialog });
      await dialog.getByRole("radio", { name: /^Reject It must/ }).check();
      await dialog.getByLabel(EN.basis).fill(BASIS);
      await dialog.getByRole("button", { name: EN.rejectSign }).click();
      await expect(dialog.getByRole("alert").filter({ hasText: EN.self })).toBeVisible();
      await expect(dialog.getByLabel(EN.basis)).toHaveValue(BASIS);

      // Offline: notice shown and submission disabled.
      await context.setOffline(true);
      await page.evaluate(() => window.dispatchEvent(new Event("offline")));
      await expect(dialog.getByText(EN.offline)).toBeVisible();
      await expect(dialog.getByRole("button", { name: EN.rejectSign })).toBeDisabled();
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(dialog.getByRole("button", { name: EN.rejectSign })).toBeEnabled();

      // Reject records a REJECT sign-off with its own basis.
      w.refuseWith = null;
      await dialog.getByRole("button", { name: EN.rejectSign }).click();
      await expect(dialog).toBeHidden();
      const last = w.bodies[w.bodies.length - 1];
      expect(last).toEqual({ path: `/api/v1/legal/mappings/${AI_MAPPING}/reject`, body: { decision: "REJECT", basis: BASIS } });
      for (const b of w.bodies) {
        expect(Object.keys(b.body).sort()).toEqual(["basis", "decision"]); // never rank, node or time
      }
      await expect(aiRow(page).getByText(EN.rejected, { exact: true })).toBeVisible();
      dialog = page.getByRole("dialog", { name: EN.dialog });
      await expect(dialog).toHaveCount(0);
    });
  });
}

test("Telugu secondary labels on the decision sheet (te)", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await mockWorld(page, { secondaryLang: "te" });
  await openCase(page);
  await expect(page.getByRole("heading", { name: new RegExp(TE.statutes) })).toBeVisible();
  await aiRow(page).getByRole("button", { name: EN.review }).click();
  const dialog = page.getByRole("dialog", { name: EN.dialog });
  await expect(dialog.getByText(TE.decision)).toBeVisible();
  await expect(dialog.getByText(TE.basis)).toBeVisible();
  // A Telugu basis passes the client word rule (letters + combining marks count as one letter).
  await dialog.getByRole("radio", { name: /^Concur The AI/ }).check();
  await dialog.getByLabel(new RegExp(EN.basis)).fill("సీజర్ మెమో మరియు చట్టం పాఠాన్ని కేసు డైరీతో సరిచూశాను");
  await expect(dialog.getByRole("button", { name: EN.approveSign })).toBeEnabled();
});
