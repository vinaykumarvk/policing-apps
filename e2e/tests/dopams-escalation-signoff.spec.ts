// AT-FR012-E07 (FR-012-legacy §5 UI; ux SCR-017; AC-012-6): DOPAMS escalation approve requires a basis and records
// through the gate. EscalationQueue Approve opens the sign-off decision sheet (decision preselected from the tapped
// button), an empty / too-short basis blocks submission, offline blocks submission, and a valid basis POSTs
// /api/v1/alerts/:id/escalation/approve with {decision: CONCUR, basis} only — never rank, node or time.
//
// Self-contained (same pattern as forensic-legal-mapping-signoff.spec.ts): dopams-ui is built once into a temporary
// directory and served from a synthetic origin; every API response is synthetic. No backend, database or secret.
import { expect, test, type Page, type Route } from "@playwright/test";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "../..");
const DOPAMS = "http://dopams.test";
const ALERT_ID = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d";
const BASIS = "Checked the seizure report and the district crime trend before escalating";

const EN = {
  title: "Escalation Queue",
  approve: "Approve",
  dialog: /Escalation decision/,
  basis: "Your independent basis",
  approveSign: "Approve and sign",
  tooShort: "Write at least 20 characters.",
  recorded: "Sign-off recorded",
  offline: "You are offline. A decision can be recorded only when you are back online.",
};

let buildRoot = "";
let dist = "";

test.beforeAll(async () => {
  test.setTimeout(300_000);
  buildRoot = mkdtempSync(join(tmpdir(), "p12-dopams-escalation-e2e-"));
  dist = join(buildRoot, "dopams-ui");
  execSync(`npm --prefix apps/dopams-ui run build -- --outDir "${dist}" --emptyOutDir`, {
    cwd: REPO_ROOT,
    env: { ...process.env, VITE_API_BASE_URL: DOPAMS },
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
  pending: boolean;
}

const supervisor = {
  user_id: "8b0a3c2e-1f4d-4e6a-9c7b-2d5e6f708193",
  username: "sp.guntur",
  full_name: "District SP",
  user_type: "OFFICER",
  email: "sp@example.test",
  phone: "",
  is_active: true,
  roles: ["SUPERVISORY_OFFICER"],
};

async function mockWorld(page: Page): Promise<World> {
  const w: World = { bodies: [], pending: true };
  await page.route("**/*", (route) => route.abort());
  await page.route(`${DOPAMS}/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (!path.startsWith("/api/")) return serveStatic(route, dist, path === "/" ? "/index.html" : path);
    const method = route.request().method();
    if (path === "/api/v1/auth/config") return route.fulfill({ json: { directLogin: false, platformLoginUrl: "http://platform.test/" } });
    if (path === "/api/v1/auth/me") return route.fulfill({ json: { user: supervisor } });
    if (path === "/api/v1/auth/platform-sso") return route.fulfill({ json: { user: supervisor } });
    if (path === "/api/v1/escalation/queue") {
      return route.fulfill({
        json: {
          queue: w.pending
            ? [{ alert_id: ALERT_ID, title: "Repeat ganja transport on NH-16", priority: "HIGH", escalation_reason: "Cross-district network suspected", requested_by_name: "CI Mangalagiri", approval_requested_at: "2026-12-03T09:00:00Z", escalation_level: 0 }]
            : [],
        },
      });
    }
    const m = /^\/api\/v1\/alerts\/([0-9a-f-]+)\/escalation\/(approve|reject)$/.exec(path);
    if (m && method === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      w.bodies.push({ path, body });
      w.pending = false;
      return route.fulfill({
        json: {
          outputId: "0b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a4c",
          outputStatus: m[2] === "approve" ? "SIGNED_CONCUR" : "REJECTED",
          signoff: { decision: body.decision, basis: body.basis, signerUserId: "sp.guntur", signedAt: "2026-12-03T10:00:00.000000Z" },
          legacyState: { state_id: "ESCALATED", pending_approval: false },
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: "NOT_FOUND", message: "x", statusCode: 404 } });
  });
  return w;
}

async function openQueue(page: Page) {
  await page.goto(`${DOPAMS}/#sso=launch-synthetic`);
  await expect(page.locator(".app-shell, main, #root > *").first()).toBeVisible();
  await page.goto(`${DOPAMS}/#/escalation-queue`);
  await expect(page.getByRole("heading", { level: 1, name: EN.title })).toBeVisible();
}

for (const viewport of [
  { width: 360, height: 800, label: "360x800", mobile: true },
  { width: 1280, height: 800, label: "1280x800", mobile: false },
]) {
  test.describe(`dopams escalation sign-off ${viewport.label}`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test(`AT-FR012-E07 approve needs a basis and records through the gate (${viewport.label})`, async ({ page, context }) => {
      const w = await mockWorld(page);
      await openQueue(page);

      await page.getByRole("button", { name: EN.approve, exact: true }).first().click();
      const dialog = page.getByRole("dialog", { name: EN.dialog });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("radio")).toHaveCount(2); // Concur / Reject — MODIFY is not allowed for ESCALATION
      const submit = dialog.getByRole("button", { name: EN.approveSign });
      const basis = dialog.getByLabel(EN.basis);

      // Empty, then too-short basis: submission blocked.
      await expect(submit).toBeDisabled();
      await basis.fill("too short");
      await basis.blur();
      await expect(dialog.getByText(EN.tooShort)).toBeVisible();
      await expect(submit).toBeDisabled();

      if (viewport.mobile) {
        const box = (await dialog.boundingBox())!;
        expect(Math.round(box.y + box.height)).toBeGreaterThanOrEqual(viewport.height - 1);
        expect(Math.round(box.width)).toBe(viewport.width);
        expect(await dialog.locator(".ui-modal__actions").evaluate((el) => getComputedStyle(el).position)).toBe("sticky");
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // Offline blocks submission even with a valid basis.
      await basis.fill(BASIS);
      await context.setOffline(true);
      await page.evaluate(() => window.dispatchEvent(new Event("offline")));
      await expect(dialog.getByText(EN.offline)).toBeVisible();
      await expect(submit).toBeDisabled();
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(submit).toBeEnabled();
      expect(w.bodies).toEqual([]);

      await submit.click();
      await expect(dialog).toBeHidden();
      expect(w.bodies).toEqual([{ path: `/api/v1/alerts/${ALERT_ID}/escalation/approve`, body: { decision: "CONCUR", basis: BASIS } }]);
      expect(Object.keys(w.bodies[0].body).sort()).toEqual(["basis", "decision"]); // never rank, node or time
      await expect(page.getByText(EN.recorded).first()).toBeVisible();
      // The approved escalation leaves the pending queue.
      await expect(page.getByRole("button", { name: EN.approve, exact: true })).toHaveCount(0);
    });
  });
}
