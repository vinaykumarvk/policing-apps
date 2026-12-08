// ADR-006 P1-07 platform-only sign-in for dopams-ui, forensic-ui and social-media-ui (D-P1-2, D-P1-3).
// A domain UI has no login screen: it asks its API GET /api/v1/auth/me; on 401 TOKEN_MISSING it navigates to
// <platform-web>/login?return_to=<current url>; on 401 TOKEN_EXPIRED it calls the platform token endpoint once
// (credentials 'include') and retries once; a second expiry redirects. Logout is the platform logout.
// Runs per domain UI (project metadata.slug) at 360x640 and 1280x800. Every response is synthetic and served in the
// browser (no backend, database, token or secret); see playwright.domain-login.config.ts for the build env.
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import { PLATFORM_API, PLATFORM_WEB } from "../playwright.domain-login.config";

const TOKEN_PATH = "/api/v1/platform/auth/token";
const LOGOUT_PATH = "/api/v1/platform/auth/logout";

function slugOf(): string {
  return String(test.info().project.metadata.slug);
}

type MeReply = "ok" | "TOKEN_MISSING" | "TOKEN_EXPIRED" | "TOKEN_INVALID";

interface MockOptions {
  /** Replies of GET /api/v1/auth/me, in order; the last one repeats. */
  me: MeReply[];
  /** Status of the platform token endpoint (default 200). */
  tokenStatus?: number;
  /** Hold /api/v1/auth/me until this resolves (to inspect the "signing in" state). */
  holdMe?: Promise<void>;
}

const user = (slug: string) => ({
  userId: "00000000-0000-4000-8000-000000000001",
  username: `${slug}.officer`,
  userType: "OFFICER",
  roles: ["ADMINISTRATOR"],
  unitId: null,
  platformScope: { tenant: "ap-police", nodes: [] },
  postings: [],
  sid: "00000000-0000-4000-8000-0000000000aa",
  stepupAt: null,
});

function cors(route: Route): Record<string, string> {
  const origin = route.request().headers()["origin"] ?? "";
  return origin
    ? {
        "access-control-allow-origin": origin,
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type",
        vary: "Origin",
      }
    : {};
}

/** Mocks this UI's own API (same origin by build), platform-api (token + logout) and platform-web (navigation target). */
async function mockStack(page: Page, opts: MockOptions) {
  const slug = slugOf();
  const calls = { me: 0, token: [] as unknown[], logout: 0, web: [] as string[] };
  await page.route("**/api/v1/**", async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(PLATFORM_API).origin) return route.fallback();
    if (url.pathname === "/api/v1/auth/me") {
      const reply = opts.me[Math.min(calls.me, opts.me.length - 1)];
      calls.me += 1;
      if (opts.holdMe) await opts.holdMe;
      if (reply === "ok") return route.fulfill({ json: { user: user(slug) } });
      return route.fulfill({ status: 401, json: { error: { code: reply, message: reply } } });
    }
    // every other domain call: an empty, successful list so the shell can render
    return route.fulfill({ json: { items: [], total: 0 } });
  });
  await page.route(`${PLATFORM_API}/**`, async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors(route) });
    if (path === TOKEN_PATH && req.method() === "POST") {
      calls.token.push(req.postDataJSON());
      const status = opts.tokenStatus ?? 200;
      return route.fulfill({
        status,
        headers: cors(route),
        json: status === 200 ? { audience: slug, expires_at: new Date(Date.now() + 300_000).toISOString() } : { error: { code: "AUTH_REQUIRED" } },
      });
    }
    if (path === LOGOUT_PATH && req.method() === "POST") {
      calls.logout += 1;
      return route.fulfill({ headers: cors(route), json: { ok: true } });
    }
    return route.fulfill({ status: 404, headers: cors(route), json: { error: { code: "NOT_FOUND" } } });
  });
  // platform-web answers navigations with 204, so the browser records the request but stays on the page.
  await page.route(`${PLATFORM_WEB}/**`, async (route) => {
    calls.web.push(route.request().url());
    return route.fulfill({ status: 204, body: "" });
  });
  return { calls };
}

/** Records whether a password input is ever attached, across the whole page lifetime. */
async function watchPasswordInputs(page: Page): Promise<{ seen: () => boolean }> {
  let seen = false;
  await page.exposeBinding("__pwSeen", () => {
    seen = true;
  });
  await page.addInitScript(() => {
    const check = () => {
      if (document.querySelector('input[type="password"], input[autocomplete="current-password"]')) {
        (window as unknown as { __pwSeen: () => void }).__pwSeen();
      }
    };
    new MutationObserver(check).observe(document, { childList: true, subtree: true, attributes: true });
  });
  return { seen: () => seen };
}

function loginRedirect(urls: string[]): URL | undefined {
  const hit = urls.find((u) => new URL(u).pathname === "/login");
  return hit ? new URL(hit) : undefined;
}

test.describe("platform-only sign-in (ADR-006 P1-07)", () => {
  test("401 TOKEN_MISSING → <platform-web>/login?return_to=<current url>; never a password field", async ({ page, baseURL }) => {
    const pw = await watchPasswordInputs(page);
    const { calls } = await mockStack(page, { me: ["TOKEN_MISSING"] });
    await page.goto("/#/alerts");
    await expect.poll(() => loginRedirect(calls.web)?.toString() ?? "").not.toBe("");
    const target = loginRedirect(calls.web)!;
    expect(target.origin).toBe(new URL(PLATFORM_WEB).origin);
    const returnTo = target.searchParams.get("return_to")!;
    expect(new URL(returnTo).origin).toBe(new URL(baseURL!).origin);
    expect(returnTo).toContain("#/alerts");
    expect(calls.token).toHaveLength(0);
    expect(pw.seen()).toBe(false);
  });

  test("401 TOKEN_EXPIRED → exactly one token refresh {audience} and one retry, then the app renders", async ({ page }) => {
    const { calls } = await mockStack(page, { me: ["TOKEN_EXPIRED", "ok"] });
    await page.goto("/");
    await expect.poll(() => calls.me).toBe(2);
    expect(calls.token).toEqual([{ audience: slugOf() }]);
    expect(loginRedirect(calls.web)).toBeUndefined();
  });

  test("a second TOKEN_EXPIRED after the refresh redirects to the platform login (no refresh loop)", async ({ page }) => {
    const { calls } = await mockStack(page, { me: ["TOKEN_EXPIRED", "TOKEN_EXPIRED"] });
    await page.goto("/");
    await expect.poll(() => loginRedirect(calls.web)?.toString() ?? "").not.toBe("");
    expect(calls.token).toHaveLength(1);
    expect(calls.me).toBe(2);
  });

  test("refresh refused (no platform session) → platform login", async ({ page }) => {
    const { calls } = await mockStack(page, { me: ["TOKEN_EXPIRED"], tokenStatus: 401 });
    await page.goto("/");
    await expect.poll(() => loginRedirect(calls.web)?.toString() ?? "").not.toBe("");
    expect(calls.token).toHaveLength(1);
  });

  test("the signing-in state has no password field and no axe violations", async ({ page }) => {
    let release!: () => void;
    const holdMe = new Promise<void>((r) => (release = r));
    const pw = await watchPasswordInputs(page);
    await mockStack(page, { me: ["ok"], holdMe });
    await page.goto("/");
    await page.waitForLoadState("domcontentloaded");
    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    expect(results.violations).toEqual([]);
    expect(pw.seen()).toBe(false);
    release();
  });

  test("logout calls the platform logout, then goes to platform-web", async ({ page }) => {
    const { calls } = await mockStack(page, { me: ["ok"] });
    await page.goto("/");
    const signOut = page.getByRole("button", { name: /sign out|log ?out/i }).first();
    if (!(await signOut.isVisible())) {
      // narrow viewports keep the sign-out action inside the navigation drawer
      await page.getByRole("button", { name: /menu|navigation/i }).first().click();
    }
    await signOut.click();
    await expect.poll(() => calls.logout).toBe(1);
    await expect.poll(() => calls.web.some((u) => new URL(u).pathname === "/")).toBe(true);
  });
});
