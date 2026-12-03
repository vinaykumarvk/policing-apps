// AP KAVACH P12 — amendment AM-P05-M2 (P05 security review MEDIUM 2): the domain UIs (dopams-ui, forensic-ui,
// social-media-ui) hold their session ONLY in the API's HttpOnly, SameSite=Strict cookie, call their API same-origin
// (/api proxy) and never store or send a bearer token; the platform-sso JSON carries no token.
//
// Self-contained (`npx playwright test e2e/tests/session-cookie-only.spec.ts` from the repo root): each UI is built with
// the DEFAULT API base (same-origin) into a temporary directory and served from a synthetic origin. The platform-sso
// call is answered by the REAL @puda/api-core exchange (registerPlatformSsoRoute + createAuthMiddleware with the
// options the three APIs use: cookieSameSite 'strict', omitTokenInBody) running in-process with a per-run Ed25519 key
// and stubbed lookups — no database, no secret. Every other API response is synthetic.
import { expect, test, type Page, type Route } from "@playwright/test";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { createAuthMiddleware, registerPlatformSsoRoute } from "@puda/api-core";
import { createJwksResolver } from "@policing-platform/authz";
import { generateTestKeyPair, launchClaims, publicKeysJson, signLaunch, type TestKeyPair } from "../../packages/authz/src/__tests__/helpers";

const REPO_ROOT = resolve(__dirname, "../..");
const JWT_SHAPE = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\./;

const APPS = [
  { appId: "dopams", dir: "dopams-ui", origin: "http://dopams.test", cookieName: "dopams_auth", legacyKeys: ["dopams_auth_token"] },
  { appId: "forensic", dir: "forensic-ui", origin: "http://forensic.test", cookieName: "forensic_auth", legacyKeys: [] as string[] },
  { appId: "social-media", dir: "social-media-ui", origin: "http://social-media.test", cookieName: "sm_auth", legacyKeys: ["sm_auth"] },
] as const;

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

let buildRoot = "";
let keys: TestKeyPair;
const dists: Record<string, string> = {};

test.beforeAll(async () => {
  test.setTimeout(300_000);
  keys = await generateTestKeyPair();
  buildRoot = mkdtempSync(join(tmpdir(), "p12-cookie-only-e2e-"));
  for (const a of APPS) {
    dists[a.appId] = join(buildRoot, a.dir);
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.VITE_API_BASE_URL; // the shipped default: same-origin /api
    execSync(`npm --prefix apps/${a.dir} run build -- --outDir "${dists[a.appId]}" --emptyOutDir`, { cwd: REPO_ROOT, env, stdio: "pipe" });
  }
});

test.afterAll(() => {
  if (buildRoot) rmSync(buildRoot, { recursive: true, force: true });
});

function serveStatic(route: Route, dist: string, pathname: string) {
  const candidate = join(dist, decodeURIComponent(pathname));
  const file = candidate.startsWith(dist) && existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(dist, "index.html");
  return route.fulfill({ status: 200, headers: { "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream" }, body: readFileSync(file) });
}

const USER = {
  user_id: "6a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d",
  username: "officer1",
  full_name: "Synthetic Officer",
  user_type: "OFFICER",
  unit_id: null,
};

/** The real api-core exchange with the domain APIs' cookie-only options; lookups stubbed (no DB). */
async function exchangeApp(appId: "dopams" | "forensic" | "social-media", cookieName: string): Promise<FastifyInstance> {
  const queryFn = async () => ({ rows: [], rowCount: 0 });
  const auth = createAuthMiddleware({
    cookieName,
    cookieSameSite: "strict",
    defaultDevSecret: `e2e-${appId}-${keys.kid}`,
    queryFn,
    appId,
  });
  const app = Fastify({ logger: false });
  await app.register(cookie);
  registerPlatformSsoRoute(app, {
    appId,
    auth,
    queryFn,
    jwks: createJwksResolver({ publicKeysJson: publicKeysJson(keys) }),
    omitTokenInBody: true,
    consumeNonce: async () => true,
    findUser: async (username) => (username === USER.username ? USER : null),
    findRoles: async () => ["SUPERVISOR"],
  });
  await app.ready();
  return app;
}

interface Seen {
  apiRequests: Array<{ url: string; authorization: string | undefined; cookie: string | undefined }>;
  jsonBodies: Array<{ path: string; body: string }>;
  ssoBody: string | null;
}

async function mockWorld(page: Page, a: (typeof APPS)[number], api: FastifyInstance): Promise<Seen> {
  const seen: Seen = { apiRequests: [], jsonBodies: [], ssoBody: null };
  await page.route("**/*", (route) => route.abort()); // nothing leaves the test
  await page.route(`${a.origin}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (!url.pathname.startsWith("/api/")) return serveStatic(route, dists[a.appId], url.pathname === "/" ? "/index.html" : url.pathname);
    const headers = await req.allHeaders();
    seen.apiRequests.push({ url: req.url(), authorization: headers["authorization"], cookie: headers["cookie"] });
    const json = (path: string, status: number, body: unknown, extra: Record<string, string> = {}) => {
      const text = JSON.stringify(body);
      seen.jsonBodies.push({ path, body: text });
      return route.fulfill({ status, headers: { "content-type": "application/json", ...extra }, body: text });
    };
    if (url.pathname === "/api/v1/auth/platform-sso") {
      const res = await api.inject({ method: "POST", url: "/api/v1/auth/platform-sso", headers: { "content-type": "application/json" }, payload: req.postData() ?? "{}" });
      seen.ssoBody = res.body;
      seen.jsonBodies.push({ path: url.pathname, body: res.body });
      const setCookie = res.headers["set-cookie"];
      return route.fulfill({
        status: res.statusCode,
        headers: { "content-type": "application/json", ...(setCookie ? { "set-cookie": Array.isArray(setCookie) ? setCookie.join("\n") : String(setCookie) } : {}) },
        body: res.body,
      });
    }
    if (url.pathname === "/api/v1/auth/config") return json(url.pathname, 200, { directLogin: false, platformLoginUrl: "http://platform.test/" });
    if (url.pathname === "/api/v1/auth/me") {
      return (headers["cookie"] ?? "").includes(`${a.cookieName}=`)
        ? json(url.pathname, 200, { user: { ...USER, roles: ["SUPERVISOR"] } })
        : json(url.pathname, 401, { error: "AUTHENTICATION_REQUIRED", message: "Missing authentication", statusCode: 401 });
    }
    return json(url.pathname, 200, {});
  });
  return seen;
}

for (const a of APPS) {
  test(`${a.appId}-ui: platform launch → cookie-only session; no token in any JSON body, storage or Authorization header (AM-P05-M2)`, async ({ page, context }) => {
    const api = await exchangeApp(a.appId, a.cookieName);
    try {
      const seen = await mockWorld(page, a, api);
      // a token stored by an earlier version must be purged on load
      await page.addInitScript((legacy: string[]) => {
        for (const k of legacy) localStorage.setItem(k, "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJsZWdhY3kifQ.legacy-signature");
      }, [...a.legacyKeys]);

      const launch = await signLaunch(launchClaims({ a: a.appId, u: USER.username, j: ["ap"], postings: [] }), { key: keys.privateKey, kid: keys.kid });
      const sso = page.waitForResponse((r) => r.url().endsWith("/api/v1/auth/platform-sso"));
      await page.goto(`${a.origin}/#sso=${encodeURIComponent(launch)}`);
      const ssoRes = await sso;
      expect(ssoRes.status()).toBe(200);

      // the real exchange answered { user } only
      const ssoJson = JSON.parse(seen.ssoBody ?? "{}") as Record<string, unknown>;
      expect(ssoJson.user).toMatchObject({ username: USER.username });
      expect(ssoJson).not.toHaveProperty("token");
      expect(seen.ssoBody).not.toMatch(JWT_SHAPE);

      // the session cookie: HttpOnly, SameSite=Strict, not readable by page script
      await expect.poll(async () => (await context.cookies(a.origin)).find((c) => c.name === a.cookieName)?.httpOnly ?? null).toBe(true);
      const sessionCookie = (await context.cookies(a.origin)).find((c) => c.name === a.cookieName)!;
      expect(sessionCookie.sameSite).toBe("Strict");
      expect(await page.evaluate(() => document.cookie)).not.toContain(a.cookieName);

      // the shell runs on the cookie: a later same-origin API call carries it (and no Authorization header)
      await expect.poll(() => seen.apiRequests.some((r) => !r.url.endsWith("/platform-sso") && (r.cookie ?? "").includes(`${a.cookieName}=`))).toBe(true);
      await page.waitForTimeout(500);

      for (const r of seen.apiRequests) {
        expect(new URL(r.url).origin, `same-origin /api: ${r.url}`).toBe(a.origin);
        expect(r.authorization, `no bearer on ${r.url}`).toBeUndefined();
      }
      for (const b of seen.jsonBodies) {
        expect(b.body, `JSON body of ${b.path}`).not.toMatch(JWT_SHAPE);
        expect(Object.keys(JSON.parse(b.body) as object), `JSON body of ${b.path}`).not.toContain("token");
      }

      // nothing token-like in web storage (legacy keys purged)
      const storage = await page.evaluate(() => {
        const dump = (s: Storage) => Array.from({ length: s.length }, (_, i) => s.key(i) as string).map((k) => [k, s.getItem(k) ?? ""] as const);
        return { local: dump(localStorage), session: dump(sessionStorage) };
      });
      for (const [k, v] of [...storage.local, ...storage.session]) {
        expect(k, "storage key").not.toMatch(/token/i);
        expect(v, `storage value of ${k}`).not.toMatch(JWT_SHAPE);
      }
      for (const k of a.legacyKeys) expect(storage.local.map(([key]) => key)).not.toContain(k);
    } finally {
      await api.close();
    }
  });

  test(`${a.appId}-api wiring: platform-sso omits the token and the session cookie is SameSite=Strict (source)`, async () => {
    const routes = readFileSync(join(REPO_ROOT, `apps/${a.appId}-api/src/routes/auth.routes.ts`), "utf8");
    const middleware = readFileSync(join(REPO_ROOT, `apps/${a.appId}-api/src/middleware/auth.ts`), "utf8");
    expect(routes).toMatch(/registerPlatformSsoRoute\(app, \{[\s\S]*?omitTokenInBody: true/);
    expect(routes).toMatch(/cookieSameSite: "strict"/);
    expect(middleware).toMatch(/cookieSameSite: "strict"/);
  });
}
