// kavach-ui browser fixtures: the kavach-api is mocked IN THE BROWSER (page.route on the same-origin /kavach/api proxy
// path), with contract-shaped responses (API-KAV-AUTH-001..003, SessionUser). No backend, database or secret is used;
// the "tokens" are opaque test strings; the exchange answers { user } and a Set-Cookie (cookie-only session).
// The real token chain (platform launch → kavach-api exchange) is covered by apps/kavach-api platform-sso-chain.test.ts.
import type { Page, Request } from "@playwright/test";
import en from "../../../apps/kavach-ui/src/locales/en";
import te from "../../../apps/kavach-ui/src/locales/te";

export const LOCALES = { en, te } as const;
export type Lang = keyof typeof LOCALES;

export const LAUNCH_TOKEN = "launch.token-value-0123456789abcdef";
export const DLG_TOKEN = "delegation.token-value-fedcba9876543210";

export interface PostingClaim {
  path: string;
  rank: string | null;
  rank_level: number | null;
  designation: string | null;
  additionalCharge?: boolean;
}

export interface Persona {
  username: string;
  displayName: string;
  roles: string[];
  scopePaths: string[];
  /** session postings (FR-012 sign-off eligibility); [] when absent */
  postings?: PostingClaim[];
}

export const PERSONAS = {
  spGuntur: { username: "p-sp-gnt", displayName: "SP Guntur", roles: ["ap_officer", "sp"], scopePaths: ["ap.rng_guntur.dst_2814"] },
  sho: { username: "p-sho-ps1", displayName: "SHO Station 1", roles: ["ap_officer", "sho"], scopePaths: ["ap.rng_guntur.dst_2814.sdv_281401.cir_28140101.ps_28140001"] },
  analyst: { username: "p-an-gnt", displayName: "Analyst Guntur", roles: ["ap_analyst", "analyst"], scopePaths: ["ap.rng_guntur.dst_2814"] },
  admin: { username: "p-admin", displayName: "Platform Admin", roles: ["platform_administrator"], scopePaths: [] },
} satisfies Record<string, Persona>;

/** Default GET /api/v1/kavach/config answer (contract KavachClientConfig; IMAGE_POLICY=testing). */
export const KAVACH_CONFIG = {
  imagePolicy: "testing",
  visionModel: "stub-vision-model-v1",
  visionRoute: "VISION_ANALYSIS",
  maxImageBytes: 10485760,
  acceptedMimeTypes: ["image/jpeg", "image/png", "image/webp"],
  uploadsAllowed: true,
  platformLaunchUrl: "http://127.0.0.1/domains/kavach",
} as const;

export interface MockOptions {
  persona?: Persona;
  language?: Lang;
  /** exchange answers this error code (status from the contract) instead of a session */
  ssoError?: { status: number; code: string };
  /** delay (ms) before the exchange answers, to observe the SsoGate */
  ssoDelayMs?: number;
  /** a session cookie exists already (reload / bookmark) */
  signedIn?: boolean;
}

export interface MockState {
  calls: { sso: Array<{ body: Record<string, unknown>; referer: string | null }>; me: number; logout: number; all: Request[] };
  /** server-side revocation: every later /me answers 401 TOKEN_REVOKED */
  revoke: () => void;
}

export async function mockKavachApi(page: Page, o: MockOptions = {}): Promise<MockState> {
  const persona = o.persona ?? PERSONAS.spGuntur;
  let session = o.signedIn ?? false;
  let revoked = false;
  const state: MockState = {
    calls: { sso: [], me: 0, logout: 0, all: [] },
    revoke: () => {
      revoked = true;
    },
  };
  const user = {
    userId: persona.username,
    username: persona.username,
    displayName: persona.displayName,
    roles: persona.roles,
    postings: persona.postings ?? [],
    scopePaths: persona.scopePaths,
    ...(o.language ? { language: o.language } : {}),
  };
  page.on("request", (r) => {
    if (r.url().includes("/kavach/")) state.calls.all.push(r);
  });
  await page.route("**/kavach/api/v1/auth/platform-sso", async (route) => {
    const req = route.request();
    state.calls.sso.push({ body: JSON.parse(req.postData() ?? "{}"), referer: (await req.headerValue("referer")) ?? null });
    if (o.ssoDelayMs) await new Promise((r) => setTimeout(r, o.ssoDelayMs));
    if (o.ssoError) {
      await route.fulfill({ status: o.ssoError.status, contentType: "application/json", body: JSON.stringify({ error: o.ssoError.code, message: o.ssoError.code, statusCode: o.ssoError.status }) });
      return;
    }
    session = true;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "set-cookie": "kavach_session=opaque; Path=/; HttpOnly; SameSite=Strict; Max-Age=900" },
      body: JSON.stringify({ user }), // cookie-only: the exchange answers { user } (contract amendment)
    });
  });
  await page.route("**/kavach/api/v1/auth/me", async (route) => {
    state.calls.me += 1;
    if (!session || revoked) {
      const code = revoked ? "TOKEN_REVOKED" : "AUTHENTICATION_REQUIRED";
      await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: code, message: code, statusCode: 401 }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(user) });
  });
  await page.route("**/kavach/api/v1/auth/logout", async (route) => {
    state.calls.logout += 1;
    session = false;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  // SCR-002 (FR-004): the query console loads the caller's recent questions on open; default = none (specs that test
  // the console register their own routes after this, which take precedence)
  await page.route("**/kavach/api/v1/query/history*", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [], nextCursor: null }) }),
  );
  // SCR-004 (FR-006): client configuration (contract KavachClientConfig, IMAGE_POLICY=testing); specs that need another
  // policy register their own route after this, which takes precedence
  await page.route("**/kavach/api/v1/kavach/config", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(KAVACH_CONFIG) }),
  );
  // SCR-012 (FR-013): the model-evaluation screen (platform administrator home) loads the version list on open;
  // default = none registered (model-evaluation.spec.ts registers its own routes after this, which take precedence)
  await page.route("**/kavach/api/v1/evaluation/models", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [] }) }),
  );
  // the platform pages a link may lead to (never reached in these tests; answered so nothing leaks to a real host)
  await page.route(/\/domains\/kavach$/, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>platform</title>" }));
  return state;
}

/** Waits for every finite animation (menus, drawer) to finish; spinners are infinite and ignored. */
export async function animationsSettled(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
}

/** The language the project runs in (mobile-te → te). */
export function projectLang(projectName: string): Lang {
  return projectName.endsWith("-te") ? "te" : "en";
}
