// AT-FR012-E08 (FR-012-legacy §5 UI; S-8 / API-LEG-008; AC-012-6): Social Media AlertDetail — legal mapping approve
// with a basis. Approve opens the sign-off decision sheet; the basis is required; a valid basis PATCHes
// /api/v1/legal/mappings/:id/review with {decision: CONCUR, basis} only (never rank, node or time); the mapping then
// shows Approved with the recorded basis.
//
// Self-contained (same pattern as forensic-legal-mapping-signoff.spec.ts): social-media-ui is built once into a
// temporary directory and served from a synthetic origin; every API response is synthetic.
import { expect, test, type Page, type Route } from "@playwright/test";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "../..");
const SM = "http://social-media.test";
const ALERT_ID = "7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f";
const MAPPING_ID = "21222324-2526-4728-8929-2a2b2c2d2e2f";
const BASIS = "Read the post and the reported threat against the section ingredients";

const EN = {
  statutes: "Applicable Statutes",
  approve: "Approve",
  dialog: /Review legal section/,
  basis: "Your independent basis",
  approveSign: "Approve and sign",
  recorded: "Sign-off recorded",
  approved: "Approved",
};

let buildRoot = "";
let dist = "";

test.beforeAll(async () => {
  test.setTimeout(300_000);
  buildRoot = mkdtempSync(join(tmpdir(), "p12-sm-legal-signoff-e2e-"));
  dist = join(buildRoot, "social-media-ui");
  execSync(`npm --prefix apps/social-media-ui run build -- --outDir "${dist}" --emptyOutDir`, {
    cwd: REPO_ROOT,
    env: { ...process.env, VITE_API_BASE_URL: SM },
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
  bodies: Array<{ path: string; method: string; body: Record<string, unknown> }>;
  status: "PENDING" | "APPROVED" | "REJECTED";
  rationale: string | null;
}

const officer = {
  user_id: "8b0a3c2e-1f4d-4e6a-9c7b-2d5e6f708194",
  username: "sp.guntur",
  full_name: "District SP",
  user_type: "OFFICER",
  email: "sp@example.test",
  phone: "",
  is_active: true,
  roles: ["SUPERVISOR"],
};

function mapping(w: World) {
  return {
    mapping_id: MAPPING_ID,
    mappingId: MAPPING_ID,
    act_name: "BNS",
    section: "351",
    statuteId: "st-351",
    mapping_source: "AUTO",
    mappingSource: "AUTO",
    reviewer_status: w.status,
    status: w.status,
    confirmed: w.status === "APPROVED",
    confidence: 82,
    rationale_text: w.rationale,
    aiOutputId: "0b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a4d",
    aiOutputStatus: w.status === "PENDING" ? "PENDING_REVIEW" : w.status === "APPROVED" ? "SIGNED_CONCUR" : "REJECTED",
  };
}

async function mockWorld(page: Page): Promise<World> {
  const w: World = { bodies: [], status: "PENDING", rationale: null };
  await page.route("**/*", (route) => route.abort());
  await page.route(`${SM}/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (!path.startsWith("/api/")) return serveStatic(route, dist, path === "/" ? "/index.html" : path);
    const method = route.request().method();
    if (path === "/api/v1/auth/config") return route.fulfill({ json: { directLogin: false, platformLoginUrl: "http://platform.test/" } });
    if (path === "/api/v1/auth/me") return route.fulfill({ json: { user: officer } });
    if (path === "/api/v1/auth/platform-sso") return route.fulfill({ json: { user: officer } });
    if (path === `/api/v1/alerts/${ALERT_ID}`) {
      return route.fulfill({
        json: { alert: { alert_id: ALERT_ID, alert_ref: "SM-ALT-0042", title: "Threatening post against a witness", alert_type: "THREAT", priority: "HIGH", state_id: "IN_REVIEW", description: "Synthetic alert", created_at: "2026-12-02T10:00:00Z" } },
      });
    }
    if (path === `/api/v1/legal/mappings/sm_alert/${ALERT_ID}`) return route.fulfill({ json: { mappings: [mapping(w)] } });
    const m = /^\/api\/v1\/legal\/mappings\/([0-9a-f-]+)\/review$/.exec(path);
    if (m && method === "PATCH") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      w.bodies.push({ path, method, body });
      w.status = body.decision === "REJECT" ? "REJECTED" : "APPROVED";
      w.rationale = String(body.basis);
      return route.fulfill({
        json: {
          outputId: "0b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a4d",
          outputStatus: w.status === "APPROVED" ? "SIGNED_CONCUR" : "REJECTED",
          signoff: { decision: body.decision, basis: body.basis, signerUserId: "sp.guntur", signedAt: "2026-12-03T10:00:00.000000Z" },
          legacyState: { reviewer_status: w.status, confirmed: w.status === "APPROVED" },
        },
      });
    }
    if (path.endsWith("/transitions")) return route.fulfill({ json: { transitions: [] } });
    if (path.endsWith("/notes")) return route.fulfill({ json: { notes: [] } });
    if (path.endsWith("/activity")) return route.fulfill({ json: { events: [] } });
    return route.fulfill({ status: 404, json: { error: "NOT_FOUND", message: "x", statusCode: 404 } });
  });
  return w;
}

async function openAlert(page: Page) {
  await page.goto(`${SM}/#sso=launch-synthetic`);
  await expect(page.locator(".app-shell, main, #root > *").first()).toBeVisible();
  await page.goto(`${SM}/#/alerts/${ALERT_ID}`);
  await expect(page.getByText(EN.statutes).first()).toBeVisible();
}

for (const viewport of [
  { width: 360, height: 800, label: "360x800", mobile: true },
  { width: 1280, height: 800, label: "1280x800", mobile: false },
]) {
  test.describe(`social-media legal-mapping sign-off ${viewport.label}`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test(`AT-FR012-E08 approve a legal mapping from AlertDetail with a basis (${viewport.label})`, async ({ page }) => {
      const w = await mockWorld(page);
      await openAlert(page);

      await page.getByRole("button", { name: EN.approve, exact: true }).click();
      const dialog = page.getByRole("dialog", { name: EN.dialog });
      await expect(dialog).toBeVisible();
      const submit = dialog.getByRole("button", { name: EN.approveSign });
      await expect(submit).toBeDisabled(); // basis required
      await dialog.getByLabel(EN.basis).fill(BASIS);
      await expect(submit).toBeEnabled();
      if (viewport.mobile) {
        const box = (await dialog.boundingBox())!;
        expect(Math.round(box.y + box.height)).toBeGreaterThanOrEqual(viewport.height - 1); // bottom sheet below 48rem
        expect(Math.round(box.width)).toBe(viewport.width);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await submit.click();
      await expect(dialog).toBeHidden();

      expect(w.bodies).toEqual([{ path: `/api/v1/legal/mappings/${MAPPING_ID}/review`, method: "PATCH", body: { decision: "CONCUR", basis: BASIS } }]);
      expect(Object.keys(w.bodies[0].body).sort()).toEqual(["basis", "decision"]); // never rank, node or time
      await expect(page.getByText(EN.recorded).first()).toBeVisible();
      await expect(page.getByText(EN.approved, { exact: true })).toBeVisible();
      await expect(page.getByText(BASIS)).toBeVisible();
      await expect(page.getByRole("button", { name: EN.approve, exact: true })).toHaveCount(0);
    });
  });
}
